// One request of the webhook outbox: the URL check, the signature and the time limit.
import type { WebhookDeliveryResource } from '@dovetail-ts/protocol'
import { messageOf } from './module-tools'
import type { ServerClock } from './options'
import { signWebhook } from './webhook-signature'

/** Where the outbox sends: the URL, and the secret that signs each request. */
export interface WebhookEndpoint {
  url: string
  /** `whsec_<Base64>`, or text. The receiver has the same secret. */
  secret: string
}

/** The default rule of the outbox: a public `https` URL with a host name. */
export function isPublicHttpsUrl(url: URL): boolean {
  if (url.protocol !== 'https:') return false
  const host = url.hostname.toLowerCase()
  // An IP address, in each form that a URL can have: IPv6 in brackets, or only digits and dots.
  if (host.startsWith('[') || /^[\d.]+$/.test(host) || !host.includes('.')) return false
  return !/(^|\.)(localhost|local|internal|lan|home|intranet)$/.test(host)
}

/** The end of an attempt: the HTTP status, or null with no answer, and the error, if any. */
export interface WebhookResult {
  status: number | null
  error: string | null
}

export interface WebhookSender {
  clock: ServerClock
  /** The most time of one request, in milliseconds. */
  timeoutMs: number
  send(url: string, init: RequestInit): Promise<Response>
  allowUrl(url: URL): boolean | Promise<boolean>
}

const failure = (error: string): WebhookResult => ({ status: null, error })

function parseUrl(text: string): URL | null {
  try {
    return new URL(text)
  } catch {
    return null
  }
}

/** Sends one request, and stops it after the time limit. */
async function sendInTime(
  { clock, timeoutMs, send }: WebhookSender,
  url: string,
  init: RequestInit,
): Promise<WebhookResult> {
  const abort = new AbortController()
  let timedOut = false
  const timer = clock.setTimeout(() => {
    timedOut = true
    abort.abort()
  }, timeoutMs)
  try {
    const response = await send(url, { ...init, signal: abort.signal })
    await response.body?.cancel().catch(() => undefined)
    const ok = response.status >= 200 && response.status < 300
    return { status: response.status, error: ok ? null : `HTTP ${response.status}` }
  } catch (error) {
    const seconds = Math.round(timeoutMs / 100) / 10
    return failure(timedOut ? `No answer in ${seconds} seconds` : messageOf(error))
  } finally {
    clock.clearTimeout(timer)
  }
}

/** One attempt of a delivery. It gives the failure of the request, and does not throw it. */
export async function postWebhook(
  sender: WebhookSender,
  endpoint: WebhookEndpoint | null | undefined,
  webhook: { delivery: WebhookDeliveryResource; body: string; traceparent: string | null },
): Promise<WebhookResult> {
  if (!endpoint) return failure('There is no endpoint with this name')
  const url = parseUrl(endpoint.url)
  if (!url) return failure('The URL of the endpoint is not valid')
  if (!(await sender.allowUrl(url))) return failure('The URL is not allowed')
  const { body, traceparent } = webhook
  const { id } = webhook.delivery
  const timestamp = Math.floor(sender.clock.now() / 1000)
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'webhook-id': id,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': await signWebhook({ secret: endpoint.secret, id, timestamp, body }),
  }
  if (traceparent) headers['traceparent'] = traceparent
  // A redirect is a failure: the signature is for this URL, and the new one is not checked.
  return sendInTime(sender, url.href, { method: 'POST', headers, body, redirect: 'manual' })
}
