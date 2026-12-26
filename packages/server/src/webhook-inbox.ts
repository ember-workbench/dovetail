// The webhook inbox: it checks each request of a source, takes it only once, and runs the handler
// of the app.
import type { JsonValue, WebhookDeliveryResource } from '@dovetail-ts/protocol'
import { answer, refuse } from './action-endpoint'
import { messageOf } from './module-tools'
import { traceparentOf } from './trace'
import { inDeliverySpan, iso, newDelivery } from './webhook-delivery'
import type { WebhookVerifier } from './webhook-signature'
import type { WebhookWork } from './webhook-work'

/** A webhook of the inbox, for the handler of the app. The signature is checked. */
export interface InboundWebhook {
  /** The id that the sender gave. */
  id: string
  event: string | null
  /** The body as it came. */
  body: string
  /** The body as JSON. Null when it is not JSON. */
  payload: JsonValue | null
  delivery: WebhookDeliveryResource
}

/** A service that sends webhooks to the app. */
export interface WebhookSource {
  /** Checks the signature: `standardWebhook(secret)`, `githubWebhook(secret)`, `stripeWebhook(secret)` or your function. */
  verify: WebhookVerifier
  /** The work of the app for one webhook. The delivery fails when it throws. */
  handle(webhook: InboundWebhook): unknown
}

const TRACEPARENT = /^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/

/** The body as text. Null when it has more than `most` bytes, or when it is not UTF-8. */
export async function readBody(request: Request, most: number): Promise<string | null> {
  const bytes = new Uint8Array(await request.arrayBuffer())
  if (bytes.length > most) return null
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

/** The body as JSON. Null when it is not JSON. */
function payloadOf(body: string): JsonValue | null {
  try {
    return JSON.parse(body) as JsonValue
  } catch {
    return null
  }
}

/** The trace that the sender of a request gave, when it is valid. */
function givenTrace(request: Request): string | undefined {
  const given = request.headers.get('traceparent')
  return given && TRACEPARENT.test(given) ? given : undefined
}

const prefixOf = (source: string) => `${source}:`

/** The inbox of `webhooks`. `maxBody` is the most bytes of a body. */
export function webhookInbox({ clock, otel, queue, log, rooms }: WebhookWork, maxBody = 1_048_576) {
  const sources = new Map<string, WebhookSource>()

  /** Runs the handler of the app for a delivery. */
  async function handle(id: string, externalId: string): Promise<void> {
    const entry = await log.store.load(id)
    if (!entry || entry.delivery.attributes.direction !== 'in') return
    const a = entry.delivery.attributes
    if (a.state === 'delivered') return
    const source = sources.get(a.peer)
    a.attempts++
    const started = clock.now()
    await inDeliverySpan(otel, `webhook receive ${a.peer}`, entry.delivery, async () => {
      try {
        if (!source) throw new Error('There is no source with this name')
        await source.handle({
          id: externalId,
          event: a.event,
          body: entry.body,
          payload: payloadOf(entry.body),
          delivery: structuredClone(entry.delivery),
        })
        Object.assign(a, { state: 'delivered', error: null })
      } catch (error) {
        // The message only: a stack can show paths and data of the server.
        Object.assign(a, { state: 'failed', error: messageOf(error) })
      }
      const now = clock.now()
      a.durationMs = now - started
      a.finishedAt = iso(now)
      await log.publish(entry)
    })
  }

  return {
    source(name: string, source: WebhookSource): void {
      if (!name || name.includes(':')) throw new Error('dovetail: a source name has no colon')
      sources.set(name, source)
    },

    async receive(name: string, request: Request): Promise<Response> {
      const source = sources.get(name)
      if (!source) return refuse(404)
      if (request.method !== 'POST') return refuse(405)
      const body = await readBody(request, maxBody)
      if (body === null) return refuse(413)
      const verified = await source.verify({ headers: request.headers, body }, clock.now())
      if (!verified) return refuse(401)
      const id = `${prefixOf(name)}${verified.id}`
      const delivery = newDelivery(id, {
        direction: 'in',
        event: verified.event,
        peer: name,
        url: null,
        maxAttempts: 1,
        createdAt: iso(clock.now()),
        traceparent: traceparentOf(otel, givenTrace(request)),
      })
      // A sender sends a webhook again when it gets no answer in time. The second one does no work.
      const isNew = await log.create(delivery, rooms, body)
      if (isNew) await queue.run(id, () => handle(id, verified.id))
      return answer(200, { meta: { duplicate: !isNew } })
    },

    /** Runs the handler again for a delivery that did not succeed. */
    retry({ id, attributes }: WebhookDeliveryResource): Promise<void> {
      return queue.run(id, () => handle(id, id.slice(prefixOf(attributes.peer).length)))
    },
  }
}
