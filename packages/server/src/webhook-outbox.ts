// The webhook outbox: it keeps each webhook of the app, sends it, and tries again after a failure.
import { isWebhookFinished, webhookUrlLabel } from '@dovetail-ts/protocol'
import type { JsonValue, WebhookDeliveryResource } from '@dovetail-ts/protocol'
import { randomId } from './module-tools'
import { traceparentOf } from './trace'
import { inDeliverySpan, iso, newDelivery } from './webhook-delivery'
import { isPublicHttpsUrl, postWebhook } from './webhook-post'
import type { WebhookEndpoint, WebhookResult } from './webhook-post'
import { DeliveryTimers } from './webhook-work'
import type { WebhookWork } from './webhook-work'

export interface OutboxOptions {
  /** Makes the id of an outbox delivery that has none. Default `crypto.randomUUID()`. */
  id?: () => string
  /** Sends the requests of the outbox. Default: the global `fetch`. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  /**
   * The wait before each new attempt, in milliseconds. A delivery has one more attempt than
   * this list has waits. Default: 5 seconds, 30 seconds, 5 minutes, 30 minutes, 2 hours.
   */
  backoffMs?: readonly number[]
  /** The most time of one attempt, in milliseconds. Default 10000. */
  timeoutMs?: number
  /**
   * True when the outbox can send to the URL. Default: only `https`, and no host that is an IP
   * address, `localhost` or a local name, so a URL of a customer cannot reach your network.
   */
  allowUrl?(url: URL): boolean | Promise<boolean>
  /** Gives an endpoint that `endpoint()` did not add, as one of a customer in your database. */
  endpoints?(
    name: string,
  ): WebhookEndpoint | undefined | null | Promise<WebhookEndpoint | undefined | null>
}

export interface OutboundWebhook {
  /** The kind of event, as `invoice.paid`. */
  event: string
  /** The data of the event. The receiver gets `{ "type", "timestamp", "data" }`. */
  payload: JsonValue
  /** The id of the delivery, and the `webhook-id` of each attempt. Default: a new id. */
  id?: string
  /** The rooms that get this delivery. Default: the rooms of the options. */
  rooms?: string | readonly string[]
  /** The W3C trace context of the code that sends. Default: the active context. */
  traceparent?: string
}

/**
 * Writes the result of an attempt that ended at `now`. `wait` is the time to the next attempt,
 * when the delivery can have one more. Gives the time of that attempt, or null.
 */
function settle(
  { attributes: a }: WebhookDeliveryResource,
  { status, error }: WebhookResult,
  now: number,
  wait: number | undefined,
): number | null {
  const next = error === null || wait === undefined ? null : now + wait
  const failed = next === null ? 'failed' : 'retrying'
  a.status = status
  a.error = error
  a.state = error === null ? 'delivered' : failed
  a.nextAttemptAt = next === null ? null : iso(next)
  a.finishedAt = next === null ? iso(now) : null
  return next
}

/** The outbox of `webhooks`. */
export function webhookOutbox(
  { clock, otel, queue, log, rooms: defaultRooms }: WebhookWork,
  options: OutboxOptions,
) {
  const {
    id: makeId = randomId,
    fetch: send = (url, init) => globalThis.fetch(url, init),
    backoffMs = [5_000, 30_000, 300_000, 1_800_000, 7_200_000],
    timeoutMs = 10_000,
    allowUrl = isPublicHttpsUrl,
  } = options
  const endpoints = new Map<string, WebhookEndpoint>()
  /** The timer of the next attempt of each delivery of this process. */
  const timers = new DeliveryTimers(clock)
  const sender = { clock, timeoutMs, send, allowUrl }

  async function endpointOf(name: string): Promise<WebhookEndpoint | null | undefined> {
    return endpoints.get(name) ?? (await options.endpoints?.(name))
  }

  /** Starts an attempt. `manual`: a person asked, so a finished delivery goes again. */
  function start(id: string, manual = false): Promise<void> {
    return queue.run(id, () => attempt(id, manual))
  }

  async function attempt(id: string, manual: boolean): Promise<void> {
    const entry = await log.store.load(id)
    if (!entry || entry.delivery.attributes.direction !== 'out') return
    const a = entry.delivery.attributes
    if (isWebhookFinished(a.state) && !manual) return
    timers.clear(id)
    a.attempts++
    const started = clock.now()
    await inDeliverySpan(otel, `webhook send ${a.peer}`, entry.delivery, async span => {
      // In a span, the receiver continues the trace of this attempt.
      const traceparent = span ? traceparentOf(otel) : a.traceparent
      const endpoint = await endpointOf(a.peer)
      const result = await postWebhook(sender, endpoint, { ...entry, traceparent })
      const now = clock.now()
      a.durationMs = now - started
      const next = settle(entry.delivery, result, now, backoffMs[a.attempts - 1])
      await log.publish(entry)
      if (next !== null) timers.set(id, next, () => void start(id))
    })
  }

  return {
    start,
    stop: () => timers.stop(),

    endpoint(name: string, endpoint: WebhookEndpoint): void {
      endpoints.set(name, endpoint)
    },

    async send(peer: string, webhook: OutboundWebhook): Promise<WebhookDeliveryResource> {
      const { id = makeId(), event } = webhook
      const createdAt = iso(clock.now())
      const known = await endpointOf(peer)
      const delivery = newDelivery(id, {
        direction: 'out',
        event,
        peer,
        url: known ? webhookUrlLabel(known.url) : null,
        maxAttempts: backoffMs.length + 1,
        createdAt,
        traceparent: traceparentOf(otel, webhook.traceparent),
      })
      const body = JSON.stringify({ type: event, timestamp: createdAt, data: webhook.payload })
      const rooms = [webhook.rooms ?? defaultRooms].flat()
      if (!(await log.create(delivery, rooms, body)))
        throw new Error(`dovetail: there is a webhook delivery with the id ${id}`)
      void start(id)
      return structuredClone(delivery)
    },
  }
}
