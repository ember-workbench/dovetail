import { describe, expect, it } from 'vitest'
import type { JsonApiDocument, WebhookDeliveryResource } from '@dovetail-ts/protocol'
import { FakeClock } from '../../test-support/src/index.ts'
import {
  MemoryWebhookStore,
  isPublicHttpsUrl,
  signWebhook,
  standardWebhook,
  webhooks,
} from '../src/index.ts'
import type { InboundWebhook, OtelApi, SnapshotProvider, WebhooksOptions } from '../src/index.ts'

const START = Date.parse('2026-12-11T09:00:00.000Z')
const SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'
type User = { id: string; admin?: boolean }
const USERS: Record<string, User> = { u1: { id: 'u1' }, u3: { id: 'u3', admin: true } }

/** A server that keeps each publish, and a receiver that answers what the test says. */
function setup(options: WebhooksOptions<User> = {}) {
  const clock = new FakeClock(START)
  const feed: { room: string; delivery: WebhookDeliveryResource }[] = []
  const providers: SnapshotProvider<User>[] = []
  const requests: { url: string; headers: Record<string, string>; body: string }[] = []
  /** The answers of the receiver, the next one first: a status, or an error. Default 200. */
  const answers: (number | Error)[] = []
  let next = 0
  const server = {
    publish(room: string, document: JsonApiDocument) {
      feed.push({ room, delivery: structuredClone(document.data as WebhookDeliveryResource) })
      return 'c1'
    },
    snapshot(provider: SnapshotProvider<User>) {
      providers.push(provider)
      return () => void providers.splice(providers.indexOf(provider), 1)
    },
    authenticate: (token: string | undefined) => Promise.resolve(USERS[token ?? ''] ?? null),
  }
  const hooks = webhooks(server, {
    clock,
    id: () => `d${++next}`,
    fetch: (url, init) => {
      requests.push({
        url,
        headers: init.headers as Record<string, string>,
        body: String(init.body),
      })
      const result = answers.shift() ?? 200
      return result instanceof Error
        ? Promise.reject(result)
        : Promise.resolve(new Response(null, { status: result }))
    },
    ...options,
  })
  hooks.endpoint('crm', { url: 'https://crm.example.com/hooks?token=abc', secret: SECRET })
  const snapshot = async (room: string) =>
    (await Promise.all(providers.map(p => p(room, null))))
      .flatMap(d => d ?? [])
      .map(d => d.data as WebhookDeliveryResource)
  /** The state and the attempts of each publish, the oldest first. */
  const states = () => feed.map(({ delivery: { attributes: a } }) => `${a.state}:${a.attempts}`)
  /** Moves the clock, and waits for the attempts that the timers started. */
  const after = async (ms: number) => {
    clock.tick(ms)
    await hooks.idle()
  }
  const manage = (token: string | null, body: unknown, method = 'POST') =>
    hooks.fetch(
      new Request('https://app.test/dovetail/webhooks', {
        method,
        headers: token ? { authorization: `Bearer ${token}` } : {},
        ...(method === 'POST'
          ? { body: typeof body === 'string' ? body : JSON.stringify(body) }
          : {}),
      }),
    )
  return { clock, feed, hooks, snapshot, states, after, requests, answers, manage, providers }
}

/** A signed request of a sender that follows Standard Webhooks. */
async function signed(id: string, body: string, at = START, secret = SECRET): Promise<Request> {
  const timestamp = Math.floor(at / 1000)
  return new Request('https://app.test/dovetail/webhooks/billing', {
    method: 'POST',
    headers: {
      'webhook-id': id,
      'webhook-timestamp': String(timestamp),
      'webhook-signature': await signWebhook({ secret, id, timestamp, body }),
    },
    body,
  })
}

describe('the outbox', () => {
  it('publishes a delivery, signs the request and marks it delivered', async () => {
    const { hooks, feed, requests, clock } = setup()
    const delivery = await hooks.send('crm', { event: 'invoice.paid', payload: { id: 7 } })
    expect(delivery).toEqual({
      type: 'webhook-delivery',
      id: 'd1',
      attributes: {
        direction: 'out',
        state: 'pending',
        event: 'invoice.paid',
        peer: 'crm',
        url: 'https://crm.example.com/hooks',
        attempts: 0,
        maxAttempts: 6,
        status: null,
        error: null,
        createdAt: '2026-12-11T09:00:00.000Z',
        nextAttemptAt: null,
        finishedAt: null,
        durationMs: null,
        traceparent: null,
      },
    })
    await hooks.idle()
    expect(requests).toHaveLength(1)
    const [request] = requests
    expect(request?.url).toBe('https://crm.example.com/hooks?token=abc')
    expect(JSON.parse(request?.body ?? '')).toEqual({
      type: 'invoice.paid',
      timestamp: '2026-12-11T09:00:00.000Z',
      data: { id: 7 },
    })
    // The receiver checks the request with the verifier of the inbox.
    const verify = standardWebhook(SECRET)
    await expect(
      verify({ headers: new Headers(request?.headers), body: request?.body ?? '' }, clock.now()),
    ).resolves.toEqual({ id: 'd1', event: 'invoice.paid' })
    expect(feed.map(entry => entry.room)).toEqual(['webhooks', 'webhooks'])
    expect(feed[1]?.delivery.attributes).toMatchObject({
      state: 'delivered',
      attempts: 1,
      status: 200,
      error: null,
      finishedAt: '2026-12-11T09:00:00.000Z',
      durationMs: 0,
    })
    // The body and the secret are not in the feed.
    expect(JSON.stringify(feed)).not.toMatch(/token=abc|whsec_|"data"/)
  })

  it('tries again after each failure, with a longer wait, and then fails', async () => {
    const { hooks, states, after, answers, feed, requests } = setup({ backoffMs: [5_000, 30_000] })
    answers.push(500, new Error('The socket closed'), 503)
    await hooks.send('crm', { event: 'invoice.paid', payload: {} })
    await hooks.idle()
    expect(states()).toEqual(['pending:0', 'retrying:1'])
    expect(feed[1]?.delivery.attributes).toMatchObject({
      status: 500,
      error: 'HTTP 500',
      nextAttemptAt: '2026-12-11T09:00:05.000Z',
      finishedAt: null,
      maxAttempts: 3,
    })
    await after(4_999)
    expect(requests).toHaveLength(1)
    await after(1)
    expect(feed[2]?.delivery.attributes).toMatchObject({
      state: 'retrying',
      attempts: 2,
      status: null,
      error: 'The socket closed',
      nextAttemptAt: '2026-12-11T09:00:35.000Z',
    })
    await after(30_000)
    expect(states()).toEqual(['pending:0', 'retrying:1', 'retrying:2', 'failed:3'])
    expect(feed[3]?.delivery.attributes).toMatchObject({
      error: 'HTTP 503',
      nextAttemptAt: null,
      finishedAt: '2026-12-11T09:00:35.000Z',
    })
    // Each attempt has the same id and a new time, so the receiver can take it only once.
    expect(requests.map(request => request.headers['webhook-id'])).toEqual(['d1', 'd1', 'd1'])
    expect(new Set(requests.map(request => request.headers['webhook-timestamp'])).size).toBe(3)
    await after(86_400_000)
    expect(requests).toHaveLength(3)
  })

  it('stops an attempt that gets no answer in time', async () => {
    let asked = () => {}
    const request = new Promise<void>(resolve => (asked = resolve))
    const slow = (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        asked()
      })
    const { hooks, clock, feed } = setup({ fetch: slow, timeoutMs: 2_500, backoffMs: [] })
    await hooks.send('crm', { event: 'ping', payload: null })
    // The signature is async work, so the test waits for the request before it moves the clock.
    await request
    clock.tick(2_500)
    await hooks.idle()
    expect(feed.at(-1)?.delivery.attributes).toMatchObject({
      state: 'failed',
      error: 'No answer in 2.5 seconds',
      durationMs: 2_500,
    })
  })

  it('sends a delivery again when a person asks', async () => {
    const { hooks, answers, states, requests } = setup({ backoffMs: [] })
    answers.push(500)
    await hooks.send('crm', { event: 'ping', payload: null })
    await hooks.idle()
    expect(states()).toEqual(['pending:0', 'failed:1'])
    const again = await hooks.retry('d1')
    expect(again?.attributes).toMatchObject({ state: 'delivered', attempts: 2, error: null })
    expect(requests).toHaveLength(2)
    await expect(hooks.retry('none')).resolves.toBeUndefined()
  })

  it('does not send to a URL that is not allowed', async () => {
    const { hooks, requests, feed } = setup({ backoffMs: [] })
    hooks.endpoint('inside', { url: 'http://10.0.0.5/hooks', secret: 's' })
    await hooks.send('inside', { event: 'ping', payload: null })
    await hooks.send('nowhere', { event: 'ping', payload: null })
    await hooks.idle()
    expect(requests).toEqual([])
    const errors = feed.filter(e => e.delivery.attributes.state === 'failed')
    expect(errors.map(e => e.delivery.attributes.error).sort()).toEqual([
      'The URL is not allowed',
      'There is no endpoint with this name',
    ])
  })

  it('asks the app for an endpoint that it does not know', async () => {
    const { hooks, requests } = setup({
      endpoints: name =>
        name === 'customer:7' ? { url: 'https://seven.example.com/in', secret: 's' } : null,
    })
    const delivery = await hooks.send('customer:7', { event: 'ping', payload: null })
    await hooks.idle()
    expect(delivery.attributes.url).toBe('https://seven.example.com/in')
    expect(requests.map(request => request.url)).toEqual(['https://seven.example.com/in'])
  })

  it('refuses a second delivery with the same id', async () => {
    const { hooks } = setup()
    await hooks.send('crm', { id: 'x1', event: 'ping', payload: null })
    await expect(hooks.send('crm', { id: 'x1', event: 'ping', payload: null })).rejects.toThrow(
      /x1/,
    )
  })

  it('starts the attempts that are due after a restart', async () => {
    const store = new MemoryWebhookStore()
    const first = setup({ store, backoffMs: [5_000] })
    first.answers.push(500)
    await first.hooks.send('crm', { event: 'ping', payload: null })
    await first.hooks.idle()
    first.hooks.stop()
    // The process stops. A new one has the same store.
    const second = setup({ store, backoffMs: [5_000] })
    second.clock.tick(4_000)
    await expect(second.hooks.resume()).resolves.toBe(0)
    second.clock.tick(1_000)
    await expect(second.hooks.resume()).resolves.toBe(1)
    await second.hooks.idle()
    expect((await second.hooks.get('d1'))?.attributes).toMatchObject({
      state: 'delivered',
      attempts: 2,
    })
  })
})

describe('isPublicHttpsUrl', () => {
  it('lets only an https URL with a public host name through', () => {
    const ok = (url: string) => isPublicHttpsUrl(new URL(url))
    expect(ok('https://hooks.example.com/in')).toBe(true)
    for (const url of [
      'http://hooks.example.com/in',
      'https://localhost/in',
      'https://app.localhost/in',
      'https://printer.local/in',
      'https://db.internal/in',
      'https://intranet/in',
      'https://127.0.0.1/in',
      'https://10.0.0.5/in',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/in',
      'https://2130706433/in',
    ])
      expect(ok(url), url).toBe(false)
  })
})

describe('the inbox', () => {
  function inbox(options: WebhooksOptions<User> = {}) {
    const world = setup(options)
    const handled: InboundWebhook[] = []
    let fail: string | null = null
    world.hooks.source('billing', {
      verify: standardWebhook(SECRET),
      handle: webhook => {
        handled.push(webhook)
        if (fail !== null) throw new Error(fail)
      },
    })
    return { ...world, handled, failWith: (message: string | null) => (fail = message) }
  }
  const BODY = '{"type":"invoice.paid","data":{"id":7}}'

  it('checks the signature, gives the webhook to the handler and publishes it', async () => {
    const { hooks, handled, feed, states } = inbox()
    const response = await hooks.receive('billing', await signed('evt_1', BODY))
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ meta: { duplicate: false } })
    expect(handled).toHaveLength(1)
    expect(handled[0]).toMatchObject({
      id: 'evt_1',
      event: 'invoice.paid',
      body: BODY,
      payload: { type: 'invoice.paid', data: { id: 7 } },
    })
    expect(states()).toEqual(['pending:0', 'delivered:1'])
    expect(feed[1]?.delivery).toMatchObject({
      id: 'billing:evt_1',
      attributes: { direction: 'in', peer: 'billing', event: 'invoice.paid', url: null },
    })
    expect(JSON.stringify(feed)).not.toContain('"data"')
  })

  it('takes a webhook with the same id only once', async () => {
    const { hooks, handled, feed } = inbox()
    await hooks.receive('billing', await signed('evt_1', BODY))
    const again = await hooks.receive('billing', await signed('evt_1', BODY))
    expect(again.status).toBe(200)
    await expect(again.json()).resolves.toEqual({ meta: { duplicate: true } })
    expect(handled).toHaveLength(1)
    expect(feed).toHaveLength(2)
  })

  it('refuses a bad signature, and keeps nothing', async () => {
    const { hooks, handled, feed } = inbox()
    const forged = await signed('evt_1', BODY, START, 'whsec_AAAA')
    expect((await hooks.receive('billing', forged)).status).toBe(401)
    const old = await signed('evt_2', BODY, START - 301_000)
    expect((await hooks.receive('billing', old)).status).toBe(401)
    expect(handled).toEqual([])
    expect(feed).toEqual([])
  })

  it('refuses an unknown source, another method and a body that is too large', async () => {
    const { hooks } = inbox({ maxBody: 64 })
    expect((await hooks.receive('other', await signed('e', BODY))).status).toBe(404)
    const get = new Request('https://app.test/dovetail/webhooks/billing')
    expect((await hooks.receive('billing', get)).status).toBe(405)
    expect((await hooks.receive('billing', await signed('e', 'x'.repeat(65)))).status).toBe(413)
    expect(() => hooks.source('a:b', { verify: () => null, handle: () => undefined })).toThrow()
  })

  it('runs the handler only once for two retries at the same time', async () => {
    const { hooks, handled, failWith } = inbox()
    failWith('The invoice is not there')
    await hooks.receive('billing', await signed('evt_1', BODY))
    failWith(null)
    handled.length = 0
    const retries = await Promise.all([hooks.retry('billing:evt_1'), hooks.retry('billing:evt_1')])
    expect(handled).toHaveLength(1)
    expect(retries.map(delivery => delivery?.attributes)).toEqual([
      expect.objectContaining({ state: 'delivered', attempts: 2 }),
      expect.objectContaining({ state: 'delivered', attempts: 2 }),
    ])
  })

  it('answers 200 when the handler fails, and runs the handler again on a retry', async () => {
    const { hooks, handled, failWith, feed } = inbox()
    failWith('The invoice is not there')
    const response = await hooks.receive('billing', await signed('evt_1', BODY))
    expect(response.status).toBe(200)
    expect(feed.at(-1)?.delivery.attributes).toMatchObject({
      state: 'failed',
      error: 'The invoice is not there',
      attempts: 1,
    })
    failWith(null)
    const again = await hooks.retry('billing:evt_1')
    expect(again?.attributes).toMatchObject({ state: 'delivered', error: null, attempts: 2 })
    expect(handled.map(webhook => webhook.id)).toEqual(['evt_1', 'evt_1'])
    // A delivered webhook does not run again.
    await hooks.retry('billing:evt_1')
    expect(handled).toHaveLength(2)
  })

  it('gives the newest deliveries of a room to a member that joins later', async () => {
    const { hooks, snapshot, clock } = inbox({ limit: 2, keepMs: 60_000 })
    await hooks.receive('billing', await signed('evt_1', BODY))
    await hooks.send('crm', { event: 'ping', payload: null })
    await hooks.send('crm', { event: 'pong', payload: null, rooms: 'team:7' })
    await hooks.idle()
    await hooks.send('crm', { event: 'last', payload: null })
    await hooks.idle()
    expect((await snapshot('webhooks')).map(d => d.id)).toEqual(['d1', 'd3'])
    expect((await snapshot('team:7')).map(d => d.id)).toEqual(['d2'])
    clock.tick(60_000)
    expect(await snapshot('webhooks')).toEqual([])
  })
})

describe('the endpoint of the app', () => {
  it('lets only a user of the rule ask for one more attempt', async () => {
    const { hooks, manage, answers, requests } = setup({
      backoffMs: [],
      canManage: user => user.admin === true,
    })
    answers.push(500)
    await hooks.send('crm', { event: 'ping', payload: null })
    await hooks.idle()
    expect((await manage('u1', { action: 'retry', id: 'd1' })).status).toBe(403)
    const response = await manage('u3', { action: 'retry', id: 'd1' })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { data: WebhookDeliveryResource }
    expect(body.data.attributes).toMatchObject({ state: 'delivered', attempts: 2 })
    expect(requests).toHaveLength(2)
  })

  it('refuses each user with no rule, and a request that is not valid', async () => {
    const { hooks, manage } = setup()
    await hooks.send('crm', { event: 'ping', payload: null })
    await hooks.idle()
    expect((await manage('u3', { action: 'retry', id: 'd1' })).status).toBe(403)
    expect((await manage(null, { action: 'retry', id: 'd1' })).status).toBe(401)
    expect((await manage('bad', { action: 'retry', id: 'd1' })).status).toBe(401)
    expect((await manage('u1', '{')).status).toBe(400)
    expect((await manage('u1', { action: 'delete', id: 'd1' })).status).toBe(400)
    expect((await manage('u1', { action: 'retry' })).status).toBe(400)
    expect((await manage('u1', { action: 'retry', id: 'none' })).status).toBe(404)
    expect((await manage('u1', { action: 'retry', id: 'x'.repeat(5000) })).status).toBe(413)
    expect((await manage('u1', {}, 'GET')).status).toBe(405)
  })
})

describe('OpenTelemetry', () => {
  function fakeOtel() {
    const spans: { name: string; attributes: Record<string, unknown>; ended: boolean }[] = []
    const extracted: Record<string, string>[] = []
    const otel: OtelApi = {
      trace: {
        getTracer: () => ({
          startActiveSpan(name, options, _context, run) {
            const span = {
              name,
              attributes: { ...options.attributes } as Record<string, unknown>,
              ended: false,
            }
            spans.push(span)
            return run({
              setAttribute: (key, value) => (span.attributes[key] = value),
              recordException: () => undefined,
              setStatus: status => (span.attributes['status'] = status.message),
              end: () => (span.ended = true),
            })
          },
        }),
      },
      context: { active: () => ({}) },
      propagation: {
        inject: (_context, carrier) => (carrier['traceparent'] = '00-aaaa-bbbb-01'),
        extract: (_context, carrier) => extracted.push(carrier),
      },
      SpanStatusCode: { ERROR: 2 },
    }
    return { otel, spans, extracted }
  }

  it('makes a span for each attempt, and sends the trace to the receiver', async () => {
    const { otel, spans, extracted } = fakeOtel()
    const { hooks, answers, requests } = setup({ otel, backoffMs: [] })
    answers.push(500)
    const delivery = await hooks.send('crm', { event: 'invoice.paid', payload: { secret: 1 } })
    await hooks.idle()
    expect(delivery.attributes.traceparent).toBe('00-aaaa-bbbb-01')
    expect(requests[0]?.headers['traceparent']).toBe('00-aaaa-bbbb-01')
    expect(extracted).toEqual([{ traceparent: '00-aaaa-bbbb-01' }])
    expect(spans).toEqual([
      {
        name: 'webhook send crm',
        ended: true,
        attributes: {
          'dovetail.webhook.id': 'd1',
          'dovetail.webhook.direction': 'out',
          'dovetail.webhook.peer': 'crm',
          'dovetail.webhook.attempt': 1,
          'dovetail.webhook.event': 'invoice.paid',
          'dovetail.webhook.state': 'failed',
          'http.response.status_code': 500,
          status: 'HTTP 500',
        },
      },
    ])
  })

  it('continues the trace of an inbox request in the span of the handler', async () => {
    const { otel, spans, extracted } = fakeOtel()
    const { hooks } = setup({ otel })
    hooks.source('billing', { verify: standardWebhook(SECRET), handle: () => undefined })
    const request = await signed('evt_1', '{}')
    const trace = `00-${'a'.repeat(32)}-${'b'.repeat(16)}-01`
    request.headers.set('traceparent', trace)
    await hooks.receive('billing', request)
    expect(extracted).toEqual([{ traceparent: trace }])
    expect(spans.map(span => [span.name, span.attributes['dovetail.webhook.state']])).toEqual([
      ['webhook receive billing', 'delivered'],
    ])
  })
})
