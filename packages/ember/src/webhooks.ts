// Webhook inbox and outbox: the deliveries of one or more rooms, with tracked state. A server
// keeps each delivery (`webhooks` of `@dovetail-ts/server`, or the webhooks of the Rails or
// Django server) and sends it as a `webhook-delivery` resource in the store feed. This reads
// the feed of its rooms, and asks the server with an HTTP request for one more attempt.
import { tracked } from '@glimmer/tracking'
import type { Connection } from '@dovetail-ts/core'
import { WEBHOOK_DELIVERY_TYPE, isWebhookDelivery, isWebhookFinished } from '@dovetail-ts/protocol'
import type { Resource, StoreOp, WebhookDeliveryResource } from '@dovetail-ts/protocol'

export interface LiveWebhooksOptions {
  /** The URL of the webhook endpoint of the server, as `/dovetail/webhooks`. `retry` needs it. */
  url?: string
  /** Sends the HTTP requests. The default is the global `fetch`. */
  fetch?: (url: string, init?: RequestInit) => Promise<Response>
  /** The token of the user. It goes in `Authorization: Bearer <token>`. */
  getToken?: () => string | undefined | Promise<string | undefined>
}

const newestFirst = (a: WebhookDeliveryResource, b: WebhookDeliveryResource) =>
  b.attributes.createdAt.localeCompare(a.attributes.createdAt) || b.id.localeCompare(a.id)

/** The webhook deliveries of rooms, live. `dovetail.webhooks(owner, rooms)` of the service makes one. */
export class LiveWebhooks {
  /** The deliveries of the rooms, the newest first. */
  @tracked deliveries: readonly WebhookDeliveryResource[] = []
  /** The message of the last retry request that failed, or null. */
  @tracked error: string | null = null

  readonly #options: LiveWebhooksOptions
  #latest = new Map<string, WebhookDeliveryResource>()
  /** The ids of the deliveries of each room. */
  #rooms = new Map<string, Set<string>>()
  #fails = new Set<(delivery: WebhookDeliveryResource) => void>()
  #stops: (() => void)[] = []
  #destroyed = false

  constructor(
    connection: Connection,
    rooms: string | readonly string[],
    options: LiveWebhooksOptions = {},
  ) {
    this.#options = options
    for (const room of typeof rooms === 'string' ? [rooms] : rooms) {
      const ids = new Set<string>()
      this.#rooms.set(room, ids)
      this.#stops.push(
        connection.onFeed(room, message => {
          for (const op of message.ops) this.#receive(ids, op)
          this.#publish()
        }),
        // A reset join: the server sends the deliveries of the room again, so the old ones go.
        connection.onReset(room, () => {
          for (const id of [...ids]) this.#forget(ids, id)
          this.#publish()
        }),
        connection.retain(room),
      )
    }
  }

  /** The webhooks that other services sent to the app. */
  get inbox(): readonly WebhookDeliveryResource[] {
    return this.deliveries.filter(delivery => delivery.attributes.direction === 'in')
  }

  /** The webhooks that the app sends to other services. */
  get outbox(): readonly WebhookDeliveryResource[] {
    return this.deliveries.filter(delivery => delivery.attributes.direction === 'out')
  }

  /** The deliveries that failed. */
  get failed(): readonly WebhookDeliveryResource[] {
    return this.deliveries.filter(delivery => delivery.attributes.state === 'failed')
  }

  /** The deliveries that wait for an attempt. */
  get waiting(): readonly WebhookDeliveryResource[] {
    return this.deliveries.filter(delivery => !isWebhookFinished(delivery.attributes.state))
  }

  /** True when `retry` can ask the server: the configuration has the URL of the endpoint. */
  get canRetry(): boolean {
    return this.#options.url !== undefined
  }

  /** The delivery with this id. */
  get(id: string): WebhookDeliveryResource | undefined {
    return this.#latest.get(id)
  }

  /**
   * Calls `listener` when a delivery that was in work here fails. It does not call it for a
   * delivery that was failed when this joined. Returns a function that stops it.
   */
  onFail(listener: (delivery: WebhookDeliveryResource) => void): () => void {
    this.#fails.add(listener)
    return () => this.#fails.delete(listener)
  }

  /**
   * Asks the server for one more attempt of a delivery, now. The server lets only the users of
   * its `canManage` rule ask. Gives false when the request failed: `error` has the message.
   * Give it as `@onRetry` of `<Dovetail::WebhookLog>`.
   */
  retry = async (id: string): Promise<boolean> => {
    const { url } = this.#options
    if (url === undefined) {
      this.error = 'Dovetail: set `webhooks.url` in configure() before retry().'
      return false
    }
    try {
      const token = await this.#options.getToken?.()
      const fetch = this.#options.fetch ?? globalThis.fetch.bind(globalThis)
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          accept: 'application/vnd.api+json',
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ action: 'retry', id }),
      })
      const answer = (await response.json().catch(() => null)) as {
        data?: Resource
        errors?: { title?: string }[]
      } | null
      if (response.status !== 200)
        throw new Error(answer?.errors?.[0]?.title || `The server answered ${response.status}.`)
      this.error = null
      // The feed sends the result too. This shows it when the feed is late.
      const after = answer?.data
      if (after && !this.#destroyed && this.#latest.has(id) && isWebhookDelivery(after)) {
        this.#latest.set(id, after)
        this.#publish()
      }
      return true
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error)
      return false
    }
  }

  /** Leaves the rooms and stops. */
  destroy(): void {
    this.#destroyed = true
    for (const stop of this.#stops.splice(0)) stop()
    this.#fails.clear()
  }

  #receive(ids: Set<string>, op: StoreOp): void {
    if (op.op === 'delete') {
      if (op.ref.type === WEBHOOK_DELIVERY_TYPE) this.#forget(ids, op.ref.id)
      return
    }
    const { data } = op.document
    for (const resource of Array.isArray(data) ? data : data ? [data] : []) {
      if (!isWebhookDelivery(resource)) continue
      const previous = this.#latest.get(resource.id)
      ids.add(resource.id)
      this.#latest.set(resource.id, resource)
      if (
        previous &&
        previous.attributes.state !== 'failed' &&
        resource.attributes.state === 'failed'
      )
        for (const listener of [...this.#fails]) listener(resource)
    }
  }

  /** Removes a delivery from a room, and from the list when no other room has it. */
  #forget(ids: Set<string>, id: string): void {
    ids.delete(id)
    for (const other of this.#rooms.values()) if (other.has(id)) return
    this.#latest.delete(id)
  }

  #publish(): void {
    this.deliveries = [...this.#latest.values()].sort(newestFirst)
  }
}
