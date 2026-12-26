// The store of the webhooks: each delivery of the inbox and of the outbox, with its body.
import { isWebhookFinished } from '@dovetail-ts/protocol'
import type { WebhookDeliveryResource } from '@dovetail-ts/protocol'

/** A delivery in a store: the resource, its rooms, the body, and when the store drops it. */
export interface StoredWebhook {
  delivery: WebhookDeliveryResource
  rooms: readonly string[]
  /** The body of the webhook, as text. Only the server reads it. */
  body: string
  /** Milliseconds since the epoch. Null while the delivery is in work. */
  expiresAt: number | null
}

/**
 * Keeps the deliveries. With more than one process, give each process a store that the
 * processes share. Each method can give a promise.
 */
export interface WebhookStore {
  /**
   * Keeps a new delivery. Gives false, and keeps nothing, when a delivery with the id is there:
   * the inbox uses that to take a webhook only once, so it must be atomic.
   */
  create(entry: StoredWebhook): boolean | Promise<boolean>
  save(entry: StoredWebhook): void | Promise<void>
  load(id: string): StoredWebhook | undefined | Promise<StoredWebhook | undefined>
  /** The newest `limit` deliveries of a room that are not expired at `now`, the oldest first. */
  list(
    room: string,
    now: number,
    limit: number,
  ): readonly WebhookDeliveryResource[] | Promise<readonly WebhookDeliveryResource[]>
  /** The ids of the outbox deliveries that wait for an attempt at `now` or before. */
  due(now: number): readonly string[] | Promise<readonly string[]>
}

/** The deliveries in the memory of one process. For one process, and for tests. */
export class MemoryWebhookStore implements WebhookStore {
  readonly #entries = new Map<string, StoredWebhook>()

  create(entry: StoredWebhook): boolean {
    if (this.#entries.has(entry.delivery.id)) return false
    this.save(entry)
    return true
  }

  save(entry: StoredWebhook): void {
    this.#entries.set(entry.delivery.id, structuredClone(entry))
  }

  load(id: string): StoredWebhook | undefined {
    const entry = this.#entries.get(id)
    return entry && structuredClone(entry)
  }

  list(room: string, now: number, limit: number): WebhookDeliveryResource[] {
    const found: WebhookDeliveryResource[] = []
    for (const [id, entry] of this.#entries) {
      if (entry.expiresAt !== null && entry.expiresAt <= now) this.#entries.delete(id)
      else if (entry.rooms.includes(room)) found.push(structuredClone(entry.delivery))
    }
    return found.slice(-limit)
  }

  due(now: number): string[] {
    const ids: string[] = []
    for (const [id, { delivery }] of this.#entries) {
      const { direction, state, nextAttemptAt } = delivery.attributes
      if (direction !== 'out' || isWebhookFinished(state)) continue
      if (nextAttemptAt === null || Date.parse(nextAttemptAt) <= now) ids.push(id)
    }
    return ids
  }
}
