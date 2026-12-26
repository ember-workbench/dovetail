// The work of the webhooks in one process: the attempts that run, the timers of the next ones, and
// the log that keeps and publishes the deliveries.
import { isWebhookFinished } from '@dovetail-ts/protocol'
import type { JsonApiDocument, WebhookDeliveryResource } from '@dovetail-ts/protocol'
import { publishTo } from './module-tools'
import type { ServerClock } from './options'
import type { OtelApi } from './trace'
import type { StoredWebhook, WebhookStore } from './webhook-store'

/** The parts that the inbox and the outbox share. */
export interface WebhookWork {
  clock: ServerClock
  otel: OtelApi | undefined
  queue: WorkQueue
  log: DeliveryLog
  /** The rooms that get each delivery. */
  rooms: readonly string[]
}

/** Keeps each delivery in the store, and publishes it to its rooms. */
export class DeliveryLog {
  readonly store: WebhookStore
  readonly #clock: ServerClock
  readonly #keepMs: number
  #stopped = false

  constructor(
    readonly server: { publish(room: string, document: JsonApiDocument): string },
    options: { store: WebhookStore; clock: ServerClock; keepMs: number | undefined },
  ) {
    this.store = options.store
    this.#clock = options.clock
    this.#keepMs = options.keepMs ?? 7 * 24 * 3_600_000
  }

  /** Keeps a new delivery. False when the store has the id. */
  async create(
    delivery: WebhookDeliveryResource,
    rooms: readonly string[],
    body: string,
  ): Promise<boolean> {
    const isNew = await this.store.create({ delivery, rooms, body, expiresAt: null })
    if (isNew) publishTo(this.server, rooms, delivery)
    return isNew
  }

  /** Keeps the new state of a delivery. After `stop`, it does not publish it. */
  async publish(entry: StoredWebhook): Promise<void> {
    const finished = isWebhookFinished(entry.delivery.attributes.state)
    entry.expiresAt = finished ? this.#clock.now() + this.#keepMs : null
    await this.store.save(entry)
    if (!this.#stopped) publishTo(this.server, entry.rooms, entry.delivery)
  }

  stop(): void {
    this.#stopped = true
  }
}

/** Runs the work of each delivery one at a time. An error of the work goes to `report`. */
export class WorkQueue {
  readonly #busy = new Map<string, Promise<void>>()

  constructor(readonly report: (error: unknown) => void) {}

  run(id: string, work: () => Promise<void>): Promise<void> {
    const before = this.#busy.get(id) ?? Promise.resolve()
    const next = before
      .then(work)
      .catch(this.report)
      .finally(() => {
        if (this.#busy.get(id) === next) this.#busy.delete(id)
      })
    this.#busy.set(id, next)
    return next
  }

  /** True when a delivery has work that is not done. */
  has(id: string): boolean {
    return this.#busy.has(id)
  }

  /** Resolves when no work is left. */
  async idle(): Promise<void> {
    while (this.#busy.size > 0) await Promise.all([...this.#busy.values()])
  }
}

/** At most one timer for each delivery. After `stop`, it starts no timer. */
export class DeliveryTimers {
  readonly #timers = new Map<string, unknown>()
  #stopped = false

  constructor(readonly clock: ServerClock) {}

  /** Runs `run` at the time `at`, in place of the timer that the delivery had. */
  set(id: string, at: number, run: () => void): void {
    this.clear(id)
    if (this.#stopped) return
    const timer = this.clock.setTimeout(
      () => {
        this.#timers.delete(id)
        run()
      },
      Math.max(at - this.clock.now(), 0),
    )
    this.#timers.set(id, timer)
  }

  clear(id: string): void {
    const timer = this.#timers.get(id)
    if (timer === undefined) return
    this.clock.clearTimeout(timer)
    this.#timers.delete(id)
  }

  stop(): void {
    this.#stopped = true
    for (const timer of this.#timers.values()) this.clock.clearTimeout(timer)
    this.#timers.clear()
  }
}
