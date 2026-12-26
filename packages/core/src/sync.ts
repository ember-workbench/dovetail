// The sync client: the optimistic ledger, the offline queue and the connection together
// (ADR 0004, ADR 0005). Each tab has one. The leader tab (Web Locks) drains the queue, and
// tells the other tabs about each answer over a BroadcastChannel.
import type {
  JsonApiDocument,
  JsonApiError,
  ResourceIdentifier,
  StoreOp,
} from '@dovetail-ts/protocol'
import { backoffDelay } from './backoff'
import type { BackoffOptions, Timers } from './backoff'
import { NetworkError, ProtocolError } from './connection'
import type { Connection } from './connection'
import type { DeadLetter, QueuedWrite } from './db'
import { OptimisticLedger, keyOf, refsOf, remapOp, tempIdMapping } from './ledger'
import type { LedgerError, StoreSink } from './ledger'
import type { WriteQueue } from './queue'
import { browserChannel, browserLocks } from './tabs'
import type { ChannelLike, LockManagerLike } from './tabs'

export interface SyncClientOptions {
  connection: Connection
  /** Where the records go: `storeSink(store)` of `@dovetail-ts/warp-drive`. */
  sink: StoreSink
  /** The write queue: `new WriteQueue(await openDovetailDB())`. */
  queue: WriteQueue
  /** The Web Locks that choose the leader tab. The default is `navigator.locks`. */
  locks?: LockManagerLike
  /** The channel to the other tabs. The default is a BroadcastChannel named `dovetail`. */
  channel?: ChannelLike
  /** The name of the leader lock. The default is `dovetail-queue`. */
  lockName?: string
  /** The timers of the retry backoff. The default is the global scope. */
  clock?: Timers
  random?: () => number
  backoff?: BackoffOptions
  /**
   * Loads the records of a subscribed room again, for example with an HTTP request. The client
   * calls it when a join gets `reset: true`: the server could not send each change after the
   * cursor of the client (ADR 0024). The documents go through the ledger, so the pending local
   * changes stay on top. With `complete: true`, the documents are all the records of the room,
   * and the client removes each other record that it got from the feed of the room. A record
   * that the feed of another subscribed room gave stays. Without this hook, a reset changes
   * only the cursor.
   */
  reload?: (room: string) => Promise<RoomReload | undefined>
}

/** The answer of the `reload` hook. */
export interface RoomReload {
  documents: JsonApiDocument[]
  /** True when `documents` has each record of the room. */
  complete?: boolean
}

/** A subscribed room. */
interface RoomSubscription {
  count: number
  stop: () => void
  release: () => void
  /** The records that the feed or a reload of the room gave, by `type:id`. */
  records: Map<string, ResourceIdentifier>
  /** The number of the newest reload. */
  started: number
  /** The reloads that wait, by number, each with the feed ops that came after its start. */
  waiting: Map<number, StoreOp[]>
}

/** The state that the UI shows. It does not depend on a framework: wrap it to make it reactive. */
export interface SyncState {
  /** The state of the connection: `idle`, `connecting`, `open`, `reconnecting`, `offline` or `closed`. */
  connection: string
  /** True when the device is online. */
  online: boolean
  /** True when this tab drains the queue. */
  leader: boolean
  /** The number of writes in the queue, of all tabs. */
  queued: number
  /** The writes that the server rejected. The UI can retry or discard each one. */
  deadLetters: DeadLetter[]
  /** The rejected local changes of this tab, which rolled back. */
  errors: readonly LedgerError[]
}

/** The messages between tabs. */
type TabMessage =
  | { type: 'changed' }
  | { type: 'ack'; id: string; op: StoreOp; document?: JsonApiDocument }
  | { type: 'reject'; id: string; status: number; errors: JsonApiError[] }
  | { type: 'discarded'; ids: string[] }

/**
 * Sends local writes through the optimistic ledger and the offline queue, and puts the store
 * feed of the subscribed rooms in the store.
 */
export class SyncClient {
  readonly ledger: OptimisticLedger
  readonly connection: Connection
  #state: SyncState
  readonly #options: SyncClientOptions
  readonly #queue: WriteQueue
  readonly #channel: ChannelLike | undefined
  readonly #clock: Timers
  #listeners = new Set<(state: SyncState) => void>()
  #stops: (() => void)[] = []
  #leader = false
  #stopped = false
  #release: (() => void) | undefined
  #draining: Promise<void> | undefined
  #again = false
  #wake: (() => void) | undefined
  /** The drain loop and the state refreshes in progress. `stop()` waits for them. */
  #busy = new Set<Promise<unknown>>()
  /** Resolves at `stop()`, so a drain that waits for a join ends. */
  #halt: Promise<void>
  #halted: () => void = () => {}
  /** The subscribed rooms: the count of subscribers, the feed, and the records of the room. */
  #rooms = new Map<string, RoomSubscription>()

  constructor(options: SyncClientOptions) {
    this.#options = options
    this.connection = options.connection
    this.#queue = options.queue
    this.#channel = 'channel' in options ? options.channel : browserChannel('dovetail')
    this.#clock = options.clock ?? globalThis
    this.ledger = new OptimisticLedger(options.sink)
    this.#halt = new Promise(resolve => (this.#halted = resolve))
    this.#state = {
      connection: this.connection.state.value,
      online: this.connection.isOnline,
      leader: false,
      queued: 0,
      deadLetters: [],
      errors: [],
    }
  }

  /** The current state. */
  get state(): SyncState {
    return this.#state
  }

  /** Calls `listener` after each change of the state. Returns a function that stops it. */
  onChange(listener: (state: SyncState) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /**
   * Applies the queued writes of an earlier page again, and asks for the leader lock. Call it
   * once, before the first write.
   */
  async start(): Promise<void> {
    // The answers that come from the leader tab during the read apply after the writes of it.
    let early: TabMessage[] | undefined = []
    this.#channel?.addEventListener('message', event => {
      const message = event.data as TabMessage
      if (early) early.push(message)
      else this.#onTabMessage(message)
    })
    for (const write of await this.#queue.writes())
      this.ledger.apply(write.id, write.op, write.base)
    const waiting = early
    early = undefined
    for (const message of waiting) this.#onTabMessage(message)
    this.#stops.push(
      this.connection.onStateChange(() => {
        void this.#refresh()
        this.#drain()
      }),
      this.ledger.onChange(() => void this.#refresh()),
    )
    const locks = this.#options.locks ?? browserLocks()
    void locks.request(
      this.#options.lockName ?? 'dovetail-queue',
      () =>
        new Promise<void>(release => {
          if (this.#stopped) return release()
          this.#leader = true
          this.#release = release
          void this.#refresh()
          this.#drain()
        }),
    )
    await this.#refresh()
  }

  /**
   * Stops this tab: it stops the listeners, waits for the send in flight (the ack timeout of
   * the connection limits the wait) and for each queue read, and then gives the leader lock to
   * another tab. After it, the host can close the database.
   */
  async stop(): Promise<void> {
    this.#stopped = true
    this.#leader = false
    this.#halted()
    this.#wake?.()
    for (const stop of this.#stops.splice(0)) stop()
    while (this.#busy.size > 0) await Promise.allSettled([...this.#busy])
    this.#release?.()
    this.#channel?.close()
  }

  /**
   * Applies `op` at once, and puts it in the queue for `room`. Resolves with the id of the
   * write when the queue has it. When the queue cannot store the write, the change rolls back and
   * the promise rejects.
   */
  async write(room: string, op: StoreOp): Promise<string> {
    const id = globalThis.crypto.randomUUID()
    // A temporary id that has a server id now goes to the queue with the server id.
    op = remapOp(op, this.ledger.idMap)
    const base = this.ledger.baseOf(op)
    this.ledger.apply(id, op)
    try {
      await this.#queue.add({ id, room, op, base })
    } catch (error) {
      // The write never goes to the server, so the change must not stay in the store.
      this.ledger.discard(id)
      throw error
    }
    await this.#changed()
    return id
  }

  /**
   * Joins `room` and puts its store feed in the store. Returns a function that stops it. The
   * client leaves the room when the last subscriber of the room stops.
   */
  subscribe(room: string): () => void {
    let entry = this.#rooms.get(room)
    if (!entry) {
      const created: RoomSubscription = {
        count: 0,
        stop: () => {},
        release: () => {},
        records: new Map(),
        started: 0,
        waiting: new Map(),
      }
      const stopFeed = this.connection.onFeed(room, message => {
        for (const held of created.waiting.values()) held.push(...message.ops)
        if (created.waiting.size > 0) return
        for (const op of message.ops) this.#receiveFrom(created, op)
      })
      const stopReset = this.connection.onReset(room, () => {
        void this.#track(this.#reload(room, created))
      })
      created.stop = () => {
        stopFeed()
        stopReset()
      }
      entry = created
    }
    const subscription = entry
    if (subscription.count++ === 0) {
      this.#rooms.set(room, entry)
      entry.release = this.connection.retain(room)
    }
    let stopped = false
    return () => {
      if (stopped) return
      stopped = true
      if (--subscription.count > 0) return
      subscription.stop()
      this.#rooms.delete(room)
      subscription.release()
      this.#giveHeld(subscription, [...subscription.waiting.keys()])
    }
  }

  /** Puts a server op of the room `entry` through the ledger, and records its records. */
  #receiveFrom(entry: RoomSubscription, op: StoreOp): void {
    for (const ref of refsOf(op)) {
      if (op.op === 'delete') entry.records.delete(keyOf(ref))
      else entry.records.set(keyOf(ref), { type: ref.type, id: ref.id })
    }
    this.ledger.receive(op)
  }

  /** Loads `room` again after a reset join, with the `reload` hook of the host. */
  async #reload(room: string, entry: RoomSubscription): Promise<void> {
    const reload = this.#options.reload
    if (!reload || this.#stopped) return
    const turn = ++entry.started
    entry.waiting.set(turn, [])
    try {
      // A host fetch can take long, so `stop()` ends the wait, as in the drain loop.
      const result = await Promise.race([reload(room), this.#halt.then(() => undefined)])
      // The answer of a later reload, and the last unsubscribe, end the wait of this one.
      if (result && !this.#stopped && entry.waiting.has(turn)) {
        const older = [...entry.waiting.keys()].filter(other => other < turn)
        this.#giveHeld(entry, older)
        this.#applyReload(entry, result)
      }
    } catch (error) {
      // The host hook failed: the room keeps the records that it has, and the feed goes on.
      console.error(error)
    } finally {
      this.#giveHeld(entry, [turn])
    }
  }

  /** Ends the wait of the reloads `turns`, and gives the feed ops that they held to the store. */
  #giveHeld(entry: RoomSubscription, turns: number[]): void {
    for (const turn of turns) {
      const held = entry.waiting.get(turn) ?? []
      entry.waiting.delete(turn)
      if (!this.#stopped) for (const op of held) this.#receiveFrom(entry, op)
    }
  }

  /** Puts the documents of a reload in the store. A complete set also removes the other records. */
  #applyReload(entry: RoomSubscription, { documents, complete }: RoomReload): void {
    const loaded = new Set<string>()
    for (const document of documents) {
      const op: StoreOp = { op: 'upsert', document }
      for (const ref of refsOf(op)) loaded.add(keyOf(ref))
      this.#receiveFrom(entry, op)
    }
    if (!complete) return
    for (const [key, ref] of [...entry.records]) {
      if (loaded.has(key) || this.#inOtherRoom(key, entry)) continue
      this.#receiveFrom(entry, { op: 'delete', ref })
    }
  }

  /** True when the feed of a subscribed room other than `entry` gave the record `key`. */
  #inOtherRoom(key: string, entry: RoomSubscription): boolean {
    return [...this.#rooms.values()].some(other => other !== entry && other.records.has(key))
  }

  /** Sends a dead letter again. Its change applies again at once. */
  async retry(id: string): Promise<void> {
    const write = await this.#queue.retry(id)
    if (!write) return
    this.ledger.dismiss(id)
    this.ledger.apply(id, write.op, write.base)
    await this.#changed()
  }

  /** Removes a dead letter, and the queued writes that depend on it. Their changes roll back. */
  async discard(id: string): Promise<void> {
    const ids = await this.#queue.discard(id)
    this.#discarded(ids)
    this.#post({ type: 'discarded', ids })
    await this.#changed()
  }

  #discarded(ids: string[]): void {
    for (const id of ids) {
      this.ledger.discard(id)
      this.ledger.dismiss(id)
    }
  }

  /** The queue changed: tell the other tabs, update the state, and drain. */
  async #changed(): Promise<void> {
    this.#post({ type: 'changed' })
    this.#drain()
    await this.#refresh()
  }

  #post(message: TabMessage): void {
    this.#channel?.postMessage(message)
  }

  #onTabMessage(message: TabMessage): void {
    if (this.#stopped) return
    switch (message.type) {
      case 'ack':
        this.ledger.ack(message.id, message.document, message.op)
        break
      case 'reject':
        this.ledger.reject(message.id, message.status, message.errors)
        break
      case 'discarded':
        this.#discarded(message.ids)
        break
      case 'changed':
        this.#drain()
        break
    }
    void this.#refresh()
  }

  #refresh(): Promise<void> {
    return this.#track(this.#read())
  }

  /** Keeps `work` in the busy set until it ends, so `stop()` waits for it. */
  #track<T>(work: Promise<T>): Promise<T> {
    this.#busy.add(work)
    void work.finally(() => this.#busy.delete(work)).catch(() => {})
    return work
  }

  async #read(): Promise<void> {
    if (this.#stopped) return
    const [writes, deadLetters] = await Promise.all([
      this.#queue.writes(),
      this.#queue.deadLetters(),
    ])
    this.#state = {
      connection: this.connection.state.value,
      online: this.connection.isOnline,
      leader: this.#leader,
      queued: writes.length,
      deadLetters,
      errors: [...this.ledger.errors],
    }
    for (const listener of [...this.#listeners]) {
      try {
        listener(this.#state)
      } catch (error) {
        // The other listeners and the drain loop go on.
        console.error(error)
      }
    }
  }

  #drain(): void {
    if (!this.#leader || this.#stopped) return
    if (this.#draining) {
      this.#again = true
      return
    }
    this.#draining = this.#track(this.#loop()).finally(() => {
      this.#draining = undefined
      if (this.#again) {
        this.#again = false
        this.#drain()
      }
    })
  }

  /** Sends the ready writes one by one, in order, while this tab leads and the connection is open. */
  async #loop(): Promise<void> {
    // The rooms that the loop holds for its sends. It releases them at the end.
    const holds = new Map<string, () => void>()
    try {
      await this.#sendAll(holds)
    } finally {
      for (const release of holds.values()) release()
    }
  }

  get #canSend(): boolean {
    return this.#leader && !this.#stopped && this.connection.isOpen
  }

  async #sendAll(holds: Map<string, () => void>): Promise<void> {
    while (this.#canSend) {
      const queued = await this.#queue.next()
      if (!queued) return
      // A write that came between the queue remap and the ack in the ledger has a temporary id.
      const write = { ...queued, op: remapOp(queued.op, this.ledger.idMap) }
      if (!holds.has(write.room)) holds.set(write.room, this.connection.retain(write.room))
      try {
        // A join can wait for a reconnect that never comes, so `stop()` ends the wait.
        await Promise.race([this.connection.join(write.room), this.#halt])
        if (this.#stopped) return
        await this.#send(write)
      } catch (error) {
        // After `stop()`, the database can close: no more queue work.
        if (this.#stopped) return
        const next = await this.#sendFailed(write, error)
        if (next === 'stop') return
        if (next === 'again') continue
      }
      this.#post({ type: 'changed' })
      await this.#refresh()
    }
  }

  /**
   * Handles a send that failed. Gives what the loop does: `done` (the write is a dead letter),
   * `again` (after the backoff) or `stop`.
   */
  async #sendFailed(write: QueuedWrite, error: unknown): Promise<'done' | 'again' | 'stop'> {
    if (error instanceof ProtocolError) {
      await this.#rejected(write.id, 403, [
        { status: '403', code: error.code, detail: error.message },
      ])
      return 'done'
    }
    if (!(error instanceof NetworkError)) throw error
    await this.#queue.attempted(write.id)
    // A closed connection drains again when it opens. An open one waits for the backoff.
    // After `stop()`, no new sleep starts: `stop()` waits for this loop.
    if (this.#stopped || !this.connection.isOpen) return 'stop'
    await this.#sleep(backoffDelay(write.attempts, this.#options.backoff, this.#options.random))
    return 'again'
  }

  async #send(write: QueuedWrite): Promise<void> {
    const result = await this.connection.write(write.id, write.room, write.op)
    if (result.status === 'ack') {
      const document = result.ack.document
      await this.#queue.remove(write.id)
      const mapping = document ? tempIdMapping(write.op, document) : undefined
      if (mapping) await this.#queue.remap(new Map([mapping]))
      // The leader shows the write of another tab too: the server does not feed it back.
      this.ledger.ack(write.id, document, write.op)
      this.#post({ type: 'ack', id: write.id, op: write.op, ...(document ? { document } : {}) })
    } else {
      const { status, errors } = result.reject
      await this.#rejected(write.id, status, errors)
    }
  }

  async #rejected(id: string, status: number, errors: JsonApiError[]): Promise<void> {
    await this.#queue.deadLetter(id, status, errors)
    this.ledger.reject(id, status, errors)
    this.#post({ type: 'reject', id, status, errors })
  }

  #sleep(ms: number): Promise<void> {
    return new Promise(resolve => {
      const timer = this.#clock.setTimeout(done, ms)
      const clock = this.#clock
      function done() {
        clock.clearTimeout(timer)
        resolve()
      }
      this.#wake = done
    })
  }
}
