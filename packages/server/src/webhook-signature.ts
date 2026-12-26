// The signatures of webhooks. The outbox signs each request as the Standard Webhooks
// specification says (https://www.standardwebhooks.com): the headers `webhook-id`,
// `webhook-timestamp` and `webhook-signature`. The inbox checks that signature, or the one of
// GitHub or Stripe, before the app reads a webhook. The code uses Web Crypto, so it runs in
// Node, in a browser and at the edge.

/** The part of a request that a verifier reads. `body` is the body as it came, not parsed again. */
export interface WebhookRequest {
  headers: Headers
  body: string
}

/** What a verified webhook says about itself. */
export interface VerifiedWebhook {
  /** The id that the sender gave. The inbox takes a webhook with the same id only once. */
  id: string
  /** The kind of event, as `invoice.paid`. Null when the sender did not say. */
  event: string | null
}

/**
 * Checks that a request comes from the sender. Gives null to refuse it. `now` is the time in
 * milliseconds.
 */
export type WebhookVerifier = (
  request: WebhookRequest,
  now: number,
) => VerifiedWebhook | null | Promise<VerifiedWebhook | null>

export interface ToleranceOptions {
  /** The most seconds between the time of the signature and now. Default 300. */
  toleranceSeconds?: number
}

const encoder = new TextEncoder()

function fromBase64(text: string): Uint8Array<ArrayBuffer> | null {
  try {
    const binary = atob(text)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
    return bytes
  } catch {
    return null
  }
}

const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
const toHex = (bytes: Uint8Array) =>
  [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')

/** The key bytes of a secret: the Base64 part after `whsec_`, or the text itself. */
function keyBytes(secret: string): Uint8Array<ArrayBuffer> {
  const decoded = secret.startsWith('whsec_') ? fromBase64(secret.slice(6)) : null
  return decoded ?? encoder.encode(secret)
}

async function hmac(key: Uint8Array<ArrayBuffer>, text: string): Promise<Uint8Array> {
  const imported = await crypto.subtle.importKey(
    'raw',
    key,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  return new Uint8Array(await crypto.subtle.sign('HMAC', imported, encoder.encode(text)))
}

/** Compares two texts in a time that does not show where they differ. */
function same(a: string, b: string): boolean {
  const left = encoder.encode(a)
  const right = encoder.encode(b)
  let difference = left.length ^ right.length
  for (let i = 0; i < left.length; i++)
    difference |= (left[i] ?? 0) ^ (right[i % right.length] ?? 0)
  return difference === 0
}

/** True when `seconds` is a time that is not too far from `now` (milliseconds). */
function inTime(seconds: number, now: number, options: ToleranceOptions): boolean {
  const tolerance = options.toleranceSeconds ?? 300
  return Number.isFinite(seconds) && Math.abs(now / 1000 - seconds) <= tolerance
}

/** The `type` and the `id` of a JSON body, when it has them as text. */
function fields(body: string): { id: string | null; type: string | null } {
  try {
    const parsed: unknown = JSON.parse(body)
    if (typeof parsed !== 'object' || parsed === null) return { id: null, type: null }
    const { id, type } = parsed as { id?: unknown; type?: unknown }
    return {
      id: typeof id === 'string' ? id : null,
      type: typeof type === 'string' ? type : null,
    }
  } catch {
    return { id: null, type: null }
  }
}

/**
 * The value of the `webhook-signature` header of the Standard Webhooks specification:
 * `v1,<Base64 of HMAC-SHA256 of "id.timestamp.body">`. `timestamp` is in seconds. A secret is
 * `whsec_<Base64>`, or text.
 */
export async function signWebhook(parts: {
  secret: string
  id: string
  timestamp: number
  body: string
}): Promise<string> {
  const signed = `${parts.id}.${parts.timestamp}.${parts.body}`
  return `v1,${toBase64(await hmac(keyBytes(parts.secret), signed))}`
}

/**
 * The verifier for a sender that follows the Standard Webhooks specification, as the outbox of
 * Dovetail does. The event is the `type` of a JSON body.
 */
export function standardWebhook(secret: string, options: ToleranceOptions = {}): WebhookVerifier {
  return async ({ headers, body }, now) => {
    const id = headers.get('webhook-id')
    const timestamp = headers.get('webhook-timestamp')
    const signatures = headers.get('webhook-signature')
    if (!id || !timestamp || !signatures) return null
    if (!/^\d+$/.test(timestamp) || !inTime(Number(timestamp), now, options)) return null
    const expected = await signWebhook({ secret, id, timestamp: Number(timestamp), body })
    // The header can have more than one signature, while the sender changes its secret.
    if (!signatures.split(' ').some(given => same(given, expected))) return null
    return { id, event: fields(body).type }
  }
}

/** The verifier for GitHub: `X-Hub-Signature-256`, `X-GitHub-Delivery` and `X-GitHub-Event`. */
export function githubWebhook(secret: string): WebhookVerifier {
  return async ({ headers, body }) => {
    const given = headers.get('x-hub-signature-256')
    const id = headers.get('x-github-delivery')
    if (!given || !id) return null
    const expected = `sha256=${toHex(await hmac(encoder.encode(secret), body))}`
    if (!same(given, expected)) return null
    return { id, event: headers.get('x-github-event') }
  }
}

/** The verifier for Stripe: `Stripe-Signature`, and the `id` and the `type` of the event. */
export function stripeWebhook(secret: string, options: ToleranceOptions = {}): WebhookVerifier {
  return async ({ headers, body }, now) => {
    const parts = (headers.get('stripe-signature') ?? '').split(',').map(part => part.split('='))
    const timestamp = parts.find(([name]) => name === 't')?.[1]
    const given = parts.filter(([name]) => name === 'v1').map(([, value]) => value ?? '')
    if (!timestamp || !/^\d+$/.test(timestamp) || given.length === 0) return null
    if (!inTime(Number(timestamp), now, options)) return null
    const expected = toHex(await hmac(encoder.encode(secret), `${timestamp}.${body}`))
    if (!given.some(value => same(value, expected))) return null
    const { id, type } = fields(body)
    return id === null ? null : { id, event: type }
  }
}
