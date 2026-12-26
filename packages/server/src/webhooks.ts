// Webhook inbox and outbox. The inbox takes the webhooks of other services: it checks the
// signature, takes each webhook only once, and gives it to the handler of the app. The outbox
// sends the webhooks of the app: it signs each request, and tries again after a failure. Each
// delivery is a `webhook-delivery` resource in the store feed, so the members of a room see
// each one live, on each transport.
import { WEBHOOK_ACTIONS, WEBHOOK_ROOM } from '@dovetail-ts/protocol'
import type { JsonApiDocument, WebhookAction, WebhookDeliveryResource } from '@dovetail-ts/protocol'
import { actionEndpoint, answer, refuse } from './action-endpoint'
import type { ActionRequest } from './action-endpoint'
import { MODULE_CLOCK } from './module-tools'
import type { ServerClock, SnapshotProvider, User } from './options'
import type { OtelApi } from './trace'
import { readBody, webhookInbox } from './webhook-inbox'
import type { WebhookSource } from './webhook-inbox'
import { webhookOutbox } from './webhook-outbox'
import type { OutboundWebhook, OutboxOptions } from './webhook-outbox'
import type { WebhookEndpoint } from './webhook-post'
import { MemoryWebhookStore } from './webhook-store'
import type { WebhookStore } from './webhook-store'
import { DeliveryLog, WorkQueue } from './webhook-work'

export { isPublicHttpsUrl } from './webhook-post'
export type { InboundWebhook, WebhookSource } from './webhook-inbox'
export type { OutboundWebhook } from './webhook-outbox'
export type { WebhookEndpoint } from './webhook-post'
export { MemoryWebhookStore } from './webhook-store'
export type { StoredWebhook, WebhookStore } from './webhook-store'

/** The part of a Dovetail server that the webhooks use. */
export interface WebhookServer<U extends User = User> {
  publish(room: string, document: JsonApiDocument): string
  snapshot(provider: SnapshotProvider<U>): () => void
  authenticate(token: string | undefined): Promise<U | null>
}

export interface WebhooksOptions<U extends User = User> extends OutboxOptions {
  store?: WebhookStore
  /** The rooms that get each delivery. Default `webhooks`. */
  rooms?: string | readonly string[]
  clock?: ServerClock
  /** The time that a finished delivery stays for a member that joins later. Default 7 days. */
  keepMs?: number
  /** The most deliveries that a member that joins a room gets. Default 100. */
  limit?: number
  /** The most bytes of the body of an inbox webhook. Default 1048576. */
  maxBody?: number
  /** True when `user` can ask for one more attempt of a delivery. Default: no user can. */
  canManage?(user: U, delivery: WebhookDeliveryResource): boolean | Promise<boolean>
  /** `import * as otel from '@opentelemetry/api'`: a span for each attempt and each handler. */
  otel?: OtelApi
  /** Gets an error of the store or of a timer. */
  onError?: (error: unknown) => void
}

export interface Webhooks {
  /** Adds a service that sends webhooks to the app. Mount `receive` for it. */
  source(name: string, source: WebhookSource): void
  /** Adds a place where the outbox sends. */
  endpoint(name: string, endpoint: WebhookEndpoint): void
  /**
   * The inbox: one request of a source. Mount it at `POST <path>/webhooks/<name>`. It answers
   * 200 when the webhook is kept, also when the handler fails, so the sender does not send it
   * again. It answers 401 for a bad signature.
   */
  receive(name: string, request: Request): Promise<Response>
  /**
   * The outbox: keeps a delivery, publishes it, and starts the first attempt. It does not wait
   * for the attempt.
   */
  send(endpoint: string, webhook: OutboundWebhook): Promise<WebhookDeliveryResource>
  /**
   * One more attempt of a delivery now: the outbox sends it again, and the inbox runs the
   * handler again when it failed. Undefined when there is no such delivery.
   */
  retry(id: string): Promise<WebhookDeliveryResource | undefined>
  get(id: string): Promise<WebhookDeliveryResource | undefined>
  /**
   * Starts the attempts that are due in the store. Call it when the process starts, and from a
   * schedule when the process can stop between two attempts. Gives the number of deliveries.
   */
  resume(): Promise<number>
  /** Resolves when no attempt and no handler is in work. For tests. */
  idle(): Promise<void>
  /**
   * The HTTP endpoint for the app: `POST` with `{ "action": "retry", "id" }` and
   * `Authorization: Bearer <token>`. Mount it at `<path>/webhooks`.
   */
  fetch(request: Request): Promise<Response>
  /** Removes the snapshot provider and stops the timers. */
  stop(): void
}

const MAX_REQUEST = 4096
/** The answer of a request for one more attempt. */
async function answerRetry<U extends User>(
  hooks: Webhooks,
  options: WebhooksOptions<U>,
  { user, fields: { id } }: ActionRequest<U, WebhookAction>,
): Promise<Response> {
  if (typeof id !== 'string' || id === '') return refuse(400)
  const delivery = await hooks.get(id)
  if (!delivery) return refuse(404)
  if ((await options.canManage?.(user, delivery)) !== true) return refuse(403)
  return answer(200, { data: (await hooks.retry(id)) ?? delivery })
}

/**
 * The webhook inbox and outbox of a Dovetail server.
 *
 *     const hooks = webhooks(server, { canManage: user => user.admin })
 *     hooks.source('stripe', { verify: stripeWebhook(secret), handle: event => bill(event) })
 *     hooks.endpoint('crm', { url: 'https://crm.example.com/hooks', secret })
 *     await hooks.send('crm', { event: 'invoice.paid', payload: { id: invoice.id } })
 */
export function webhooks<U extends User = User>(
  server: WebhookServer<U>,
  options: WebhooksOptions<U> = {},
): Webhooks {
  const { clock = MODULE_CLOCK, store = new MemoryWebhookStore(), limit = 100, otel } = options
  const rooms = [options.rooms ?? WEBHOOK_ROOM].flat()
  const queue = new WorkQueue(error => options.onError?.(error))
  const log = new DeliveryLog(server, { store, clock, keepMs: options.keepMs })
  const inbox = webhookInbox({ clock, otel, queue, log, rooms }, options.maxBody)
  const outbox = webhookOutbox({ clock, otel, queue, log, rooms }, options)

  const stopSnapshot = server.snapshot(async room =>
    (await store.list(room, clock.now(), limit)).map(delivery => ({ data: delivery })),
  )

  const hooks: Webhooks = {
    source: inbox.source,
    receive: inbox.receive,
    endpoint: outbox.endpoint,
    send: outbox.send,

    async retry(id) {
      const entry = await store.load(id)
      if (!entry) return undefined
      if (entry.delivery.attributes.direction === 'out') await outbox.start(id, true)
      else await inbox.retry(entry.delivery)
      return (await store.load(id))?.delivery
    },

    async get(id) {
      return (await store.load(id))?.delivery
    },

    async resume() {
      const ids = await store.due(clock.now())
      for (const id of ids) if (!queue.has(id)) void outbox.start(id)
      return ids.length
    },

    idle: () => queue.idle(),

    fetch: actionEndpoint(
      server,
      { actions: WEBHOOK_ACTIONS, most: MAX_REQUEST, read: readBody },
      request => answerRetry(hooks, options, request),
    ),

    stop() {
      stopSnapshot()
      log.stop()
      outbox.stop()
    },
  }
  return hooks
}
