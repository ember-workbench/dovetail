import { describe, expect, it } from 'vitest'
import {
  githubWebhook,
  signWebhook,
  standardWebhook,
  stripeWebhook,
} from '../src/webhook-signature.ts'

const SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'
const ID = 'msg_p5jXN8AQM9LWM0D4loKWxJek'
const AT = 1614265330
const BODY = '{"test": 2432232314}'
const SIGNATURE = 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE='
const NOW = AT * 1000

const hex = async (secret: string, text: string) => {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const bytes = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text)),
  )
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

describe('signWebhook', () => {
  it('makes the signature of the Standard Webhooks specification', async () => {
    await expect(signWebhook({ secret: SECRET, id: ID, timestamp: AT, body: BODY })).resolves.toBe(
      SIGNATURE,
    )
  })

  it('takes a secret with no prefix as text', async () => {
    const signature = await signWebhook({ secret: 'plain', id: 'm1', timestamp: 1, body: '{}' })
    expect(signature).toMatch(/^v1,[A-Za-z0-9+/]{43}=$/)
    expect(signature).not.toBe(
      await signWebhook({ secret: 'other', id: 'm1', timestamp: 1, body: '{}' }),
    )
  })
})

describe('standardWebhook', () => {
  const headers = (more: Record<string, string> = {}) =>
    new Headers({
      'webhook-id': ID,
      'webhook-timestamp': String(AT),
      'webhook-signature': SIGNATURE,
      ...more,
    })
  const verify = standardWebhook(SECRET)

  it('accepts a signed request, and gives its id and its event', async () => {
    await expect(verify({ headers: headers(), body: BODY }, NOW)).resolves.toEqual({
      id: ID,
      event: null,
    })
    const typed = '{"type":"invoice.paid","data":{}}'
    const signature = await signWebhook({ secret: SECRET, id: ID, timestamp: AT, body: typed })
    await expect(
      verify({ headers: headers({ 'webhook-signature': signature }), body: typed }, NOW),
    ).resolves.toEqual({ id: ID, event: 'invoice.paid' })
  })

  it('accepts one good signature in a list, as during a change of the secret', async () => {
    const list = `v1,${'A'.repeat(43)}= v2,other ${SIGNATURE}`
    await expect(
      verify({ headers: headers({ 'webhook-signature': list }), body: BODY }, NOW),
    ).resolves.not.toBeNull()
  })

  it('refuses a changed body, a wrong secret and a missing header', async () => {
    await expect(verify({ headers: headers(), body: `${BODY} ` }, NOW)).resolves.toBeNull()
    await expect(
      standardWebhook('whsec_AAAA')({ headers: headers(), body: BODY }, NOW),
    ).resolves.toBeNull()
    for (const name of ['webhook-id', 'webhook-timestamp', 'webhook-signature']) {
      const missing = headers()
      missing.delete(name)
      await expect(verify({ headers: missing, body: BODY }, NOW)).resolves.toBeNull()
    }
  })

  it('refuses a request that is too old or too new', async () => {
    await expect(verify({ headers: headers(), body: BODY }, NOW + 301_000)).resolves.toBeNull()
    await expect(verify({ headers: headers(), body: BODY }, NOW - 301_000)).resolves.toBeNull()
    await expect(verify({ headers: headers(), body: BODY }, NOW + 299_000)).resolves.not.toBeNull()
    const long = standardWebhook(SECRET, { toleranceSeconds: 3600 })
    await expect(long({ headers: headers(), body: BODY }, NOW + 301_000)).resolves.not.toBeNull()
  })
})

describe('githubWebhook', () => {
  it('checks X-Hub-Signature-256, and reads the delivery and the event', async () => {
    const verify = githubWebhook('s3cret')
    const body = '{"action":"opened"}'
    const headers = new Headers({
      'x-hub-signature-256': `sha256=${await hex('s3cret', body)}`,
      'x-github-delivery': 'gh-1',
      'x-github-event': 'pull_request',
    })
    await expect(verify({ headers, body }, NOW)).resolves.toEqual({
      id: 'gh-1',
      event: 'pull_request',
    })
    await expect(verify({ headers, body: `${body} ` }, NOW)).resolves.toBeNull()
    headers.delete('x-github-delivery')
    await expect(verify({ headers, body }, NOW)).resolves.toBeNull()
  })
})

describe('stripeWebhook', () => {
  it('checks Stripe-Signature with its time, and reads the id and the type of the event', async () => {
    const verify = stripeWebhook('whsec_test')
    const body = '{"id":"evt_1","type":"invoice.paid"}'
    const signed = `t=${AT},v1=${await hex('whsec_test', `${AT}.${body}`)},v0=old`
    const headers = new Headers({ 'stripe-signature': signed })
    await expect(verify({ headers, body }, NOW)).resolves.toEqual({
      id: 'evt_1',
      event: 'invoice.paid',
    })
    await expect(verify({ headers, body }, NOW + 301_000)).resolves.toBeNull()
    await expect(verify({ headers, body: body.replace('evt_1', 'evt_2') }, NOW)).resolves.toBeNull()
    await expect(
      verify({ headers: new Headers({ 'stripe-signature': 'v1=abc' }), body }, NOW),
    ).resolves.toBeNull()
  })
})
