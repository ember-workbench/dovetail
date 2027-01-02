// The sync of one CRDT document in a room (protocol "Documents", ADR 0015). It joins the room,
// runs the doc sync, sends the local updates, applies the remote ones, and keeps each local
// update in a DocStorage until the server has it.
import { applySyncStep, syncStep1 } from '@dovetail-ts/crdt'
import type { DocCache, DocHandle, DocStorage } from '@dovetail-ts/crdt'
import { fromBase64, toBase64 } from '@dovetail-ts/protocol'
import type { DocSyncMessage, ErrorCode } from '@dovetail-ts/protocol'
import { linkAwareness } from './awareness-link'
import type { Timers } from './backoff'
import { ProtocolError } from './connection'
import type { Connection } from './connection'

export interface DocSessionOptions {
  connection: Connection
  room: string
  /** The name of the document in the room. */
  doc: string
  /** The document: `engine.create()`. */
  handle: DocHandle
  /** Where the local updates wait until the server has them: `IndexedDBDocStorage` or `MemoryDocStorage`. */
  storage: DocStorage
  /**
   * The last snapshot of the document: `IndexedDBDocCache` or `MemoryDocCache`. The session
   * applies it before the sync, and saves a new one when it is synced, and when it stops while it
   * is synced. Thus the cache has only content that the server has.
   */
  cache?: DocCache
  /** The timers of the awareness renewal. The default is the global scope. */
  clock?: Timers
  /** The time in ms between two sends of the local awareness state. Default 15 000. */
  awarenessRenewal?: number
}

/** The origin of the updates from the server and from the storage. They are not sent again. */
const REMOTE = Symbol('dovetail:remote')

/** The refusals of an update that the server never takes. A later send of it cannot help. */
const FINAL: readonly ErrorCode[] = ['invalid-message', 'too-large']

/** The most stored updates that go out at once. */
const GROUP = 100
/** The time in ms that a connection waits for each stored update: 100 updates in one second. */
const UPDATE_EVERY = 10
/** The time in ms before a round that got no answer runs again. */
const RETRY_AFTER = 5000

/** When each connection can send its next group. Its sessions share the frame limit of the server. */
const turns = new WeakMap<Connection, Promise<void>>()

/**
 * Syncs one document of a room with the server. Call `start()` once, and `destroy()` at the
 * end. The room awareness goes to `handle.awareness`.
 *
 * Each local update goes to the storage, and to the server when the room is joined. After each
 * join, the session sends step 1 and each stored update, and then a ping. The server handles
 * the messages of a connection in order, so at the pong it has the updates: the session
 * clears the storage and is `synced`.
 *
 * When the server refuses an update or the room, the session has a `refusal` and is not `synced`.
 * The updates stay in the storage, and go out again after the next join or the next update. The
 * session does not keep an update that the server never takes (`invalid-message`, `too-large`).
 * The document of the page then has a change that the server never gets, so that session is not
 * `synced` again.
 */
export class DocSession {
  readonly connection: Connection
  readonly room: string
  readonly doc: string
  readonly handle: DocHandle
  readonly #storage: DocStorage
  readonly #options: DocSessionOptions
  #stops: (() => void)[] = []
  #synced = false
  #refusal: ProtocolError | undefined
  /** True when the server refused an update that it never takes. */
  #lost = false
  /** True when the server refused something since the start of the round, and can take it later. */
  #refused = false
  /** True when each stored update went out after the last join, and no refusal came after it. */
  #flushed = false
  /** True when the server answered the step 1 of the current join. */
  #answered = false
  /** The number of the current join. A round of an earlier join stops. */
  #join = 0
  #live = false
  /** True after `start()` applied the cache, so a save does not replace it with less. */
  #loaded = false
  /** The count of local updates. A clear waits until no update came during the ping. */
  #appended = 0
  /** The local updates that the storage could not keep. They go again after the next join. */
  #unsaved: Uint8Array[] = []
  /** The count of `#unsaved` updates that went out after the last join, with no refusal after it. */
  #unsavedSent = 0
  #destroyed = false
  #confirming = false
  #again = false
  /** The storage calls, in order. */
  #chain: Promise<unknown> = Promise.resolve()
  #listeners = new Set<(synced: boolean) => void>()
  #refusalListeners = new Set<(refusal: ProtocolError | undefined) => void>()

  constructor(options: DocSessionOptions) {
    this.#options = options
    this.connection = options.connection
    this.room = options.room
    this.doc = options.doc
    this.handle = options.handle
    this.#storage = options.storage
    // Listen at once, so a local update before `start()` goes to the storage, and the first
    // join sends it.
    this.#stops.push(
      this.handle.onUpdate((update, origin) => {
        if (origin !== REMOTE) this.#local(update)
      }),
    )
  }

  /** True when the server has each local update, and this client has the server updates. */
  get synced(): boolean {
    return this.#synced
  }

  /** Calls `listener` on each change of `synced`. Returns a function that stops it. */
  onSyncChange(listener: (synced: boolean) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /**
   * Why the server does not have each local update: it refused an update or the room. It is the
   * first refusal, and undefined again when the server has the updates.
   */
  get refusal(): ProtocolError | undefined {
    return this.#refusal
  }

  /** Calls `listener` on each change of `refusal`. Returns a function that stops it. */
  onRefusalChange(listener: (refusal: ProtocolError | undefined) => void): () => void {
    this.#refusalListeners.add(listener)
    return () => this.#refusalListeners.delete(listener)
  }

  /**
   * Applies the stored updates of an earlier page, and joins the room. A local update before
   * it is not lost: it waits in the storage, and the join sends it.
   */
  async start(): Promise<void> {
    const cache = this.#options.cache
    // A cache that cannot load is only a lost cache: the sync gives the content.
    const snapshot = cache
      ? await this.#store(() => cache.load(this.room, this.doc)).catch(() => undefined)
      : undefined
    if (snapshot) {
      try {
        this.handle.applyUpdate(snapshot, REMOTE)
      } catch {
        // A bad snapshot is only a lost cache: the sync gives the content.
      }
    }
    this.#loaded = true
    const stored = await this.#store(() => this.#storage.load(this.room, this.doc))
    if (this.#destroyed) return
    for (const update of stored) this.handle.applyUpdate(update, REMOTE)
    const { connection, room } = this
    this.#stops.push(
      connection.onMessage('doc-update', message => {
        if (message.room === room && message.doc === this.doc && message.update !== '') {
          this.handle.applyUpdate(fromBase64(message.update), REMOTE)
        }
      }),
      connection.onMessage('doc-sync', message => this.#onSync(message)),
      connection.onMessage('error', message => {
        if (message.room === room && message.doc === this.doc)
          this.#refuse(new ProtocolError(message.code, message.message))
      }),
      connection.onRefusal(room, error => {
        this.#refuse(error)
        this.#stop()
      }),
      connection.onJoin(room, () => this.#joined()),
      connection.onStateChange(() => {
        if (!connection.isOpen) this.#stop()
      }),
      // `destroy()` runs the stops in reverse order, so the room is released after the null
      // awareness state.
      connection.retain(room),
      linkAwareness(connection, room, this.handle.awareness, {
        ...(this.#options.clock ? { clock: this.#options.clock } : {}),
        ...(this.#options.awarenessRenewal === undefined
          ? {}
          : { renewEvery: this.#options.awarenessRenewal }),
      }),
    )
  }

  /** Stops the sync and leaves the room. The updates that the server does not have stay stored. */
  async destroy(): Promise<void> {
    this.#stop()
    this.#destroyed = true
    for (const stop of this.#stops.splice(0).reverse()) stop()
    this.#listeners.clear()
    this.#refusalListeners.clear()
    await this.#chain
  }

  #local(update: Uint8Array): void {
    this.#appended++
    this.#store(() => this.#storage.append(this.room, this.doc, update)).catch(() => {
      this.#unsaved.push(update)
    })
    this.#setSynced(false)
    if (!this.#live) return
    this.#send(update)
    void this.#confirm()
  }

  /** The session is not in the room now, so the round in work must not clear the storage. */
  #stop(): void {
    // The document can have remote updates that came after the last snapshot.
    if (this.#synced) this.#saveSnapshot()
    this.#live = false
    this.#join++
    this.#confirming = false
    this.#setSynced(false)
  }

  #joined(): void {
    this.#stop()
    this.#live = true
    this.#flushed = false
    this.#unsavedSent = 0
    this.#answered = false
    void this.#confirm()
  }

  /** Asks the server for the updates that this client does not have. */
  #ask(): void {
    const step = syncStep1(this.handle)
    if (step.step !== 1) return
    this.#sendMessage({
      type: 'doc-sync',
      room: this.room,
      doc: this.doc,
      step: 1,
      stateVector: toBase64(step.stateVector),
    })
  }

  /**
   * Sends the waiting updates. The first one goes alone: when the server refuses it, the others
   * wait too. The others go in groups, below the frame limit of the server. Over that limit, the
   * server closes the connection.
   */
  async #flush(join: number): Promise<void> {
    // An append that waits can still fail.
    await this.#chain
    let failure: { error: unknown } | undefined
    const stored = await this.#store(() => this.#storage.load(this.room, this.doc)).catch(
      (error: unknown): Uint8Array[] => {
        failure = { error }
        return []
      },
    )
    const unsaved = this.#unsaved.length
    await this.#sendAll([...this.#unsaved.slice(this.#unsavedSent), ...stored], join)
    if (join !== this.#join || this.#refused) return
    this.#unsavedSent = unsaved
    if (!failure) {
      this.#flushed = true
      return
    }
    // The storage can have more updates, so the session loads it again later. The server has the
    // updates that are only in memory now, so they do not go out again.
    await this.connection.ping()
    if (join !== this.#join || this.#refused) return
    this.#unsaved.splice(0, unsaved)
    this.#unsavedSent = 0
    throw failure.error
  }

  async #sendAll([first, ...others]: Uint8Array[], join: number): Promise<void> {
    if (!first || join !== this.#join) return
    this.#send(first)
    if (others.length > 0) await this.connection.ping()
    for (let i = 0; i < others.length; i += GROUP) {
      const group = others.slice(i, i + GROUP)
      if (join !== this.#join || this.#refused) return
      await this.#turn(group.length)
      if (join !== this.#join || this.#refused) return
      for (const update of group) this.#send(update)
    }
  }

  /** Waits until the connection can send `count` updates, and takes that time from the next group. */
  #turn(count: number): Promise<void> {
    const turn = turns.get(this.connection) ?? Promise.resolve()
    turns.set(
      this.connection,
      turn.then(() => this.#pause(count * UPDATE_EVERY)),
    )
    return turn
  }

  #pause(ms: number): Promise<void> {
    const clock: Timers = this.#options.clock ?? globalThis
    return new Promise(resolve => clock.setTimeout(() => resolve(), ms))
  }

  #refuse(error: ProtocolError): void {
    const final = FINAL.includes(error.code)
    if (!this.#refusal || (final && !this.#lost)) this.#setRefusal(error)
    if (final) {
      this.#lost = true
    } else {
      this.#refused = true
      this.#flushed = false
      this.#unsavedSent = 0
    }
    this.#setSynced(false)
  }

  #onSync(message: DocSyncMessage): void {
    if (message.room !== this.room || message.doc !== this.doc) return
    if (message.step === 2) {
      this.#answered = true
      // The server sends an empty update for a document that it does not have.
      if (message.update !== '') {
        applySyncStep(this.handle, { step: 2, update: fromBase64(message.update) }, REMOTE)
      }
      return
    }
    const answer = applySyncStep(this.handle, {
      step: 1,
      stateVector: fromBase64(message.stateVector),
    })
    if (answer?.step === 2) {
      this.#sendMessage({
        type: 'doc-sync',
        room: this.room,
        doc: this.doc,
        step: 2,
        update: toBase64(answer.update),
      })
    }
  }

  /** Runs rounds until no local update came during the last one. */
  async #confirm(): Promise<void> {
    if (this.#confirming) {
      this.#again = true
      return
    }
    const join = this.#join
    this.#confirming = true
    do {
      this.#again = false
      try {
        await this.#round(join)
      } catch {
        // The connection closed, and the next join starts a new round. Or the pong did not come in
        // time, or the storage failed.
        if (join === this.#join) await this.#pause(RETRY_AFTER)
        this.#again = true
      }
    } while (this.#again && join === this.#join)
    if (join === this.#join) this.#confirming = false
  }

  /**
   * Sends the stored updates when they did not all go out after the join, then pings. At the pong
   * the server has each update that was sent and not refused, so the storage clears when no local
   * update came in the meantime.
   */
  async #round(join: number): Promise<void> {
    const count = this.#appended
    const done = () => join === this.#join && !this.#refused
    this.#refused = false
    if (!this.#answered) this.#ask()
    if (!this.#flushed) await this.#flush(join)
    if (!done()) return
    await this.connection.ping()
    if (!done()) return
    if (count !== this.#appended) return
    await this.#store(() => this.#storage.clear(this.room, this.doc))
    if (!done() || count !== this.#appended) return
    this.#unsaved = []
    if (this.#lost) return
    // The listeners can make an edit, and the server does not have it yet.
    this.#saveSnapshot()
    this.#setRefusal(undefined)
    if (count === this.#appended) this.#setSynced(true)
  }

  #send(update: Uint8Array): void {
    this.#sendMessage({
      type: 'doc-update',
      room: this.room,
      doc: this.doc,
      update: toBase64(update),
    })
  }

  #sendMessage(message: Parameters<Connection['send']>[0]): void {
    if (!this.#live) return
    try {
      this.connection.send(message)
    } catch {
      // The connection closed. The update stays stored, and the next join sends it.
    }
  }

  #saveSnapshot(): void {
    const cache = this.#options.cache
    // After an update that the server never takes, the document is not the one of the server.
    if (!cache || !this.#loaded || this.#lost) return
    // The cache is not the source of truth, so a failed save is not an error.
    try {
      const snapshot = this.handle.snapshot()
      this.#store(() => cache.save(this.room, this.doc, snapshot)).catch(() => {})
    } catch {
      // The engine could not make the snapshot.
    }
  }

  #store<T>(run: () => Promise<T>): Promise<T> {
    const result = this.#chain.then(run)
    this.#chain = result.catch(() => {})
    return result
  }

  #setSynced(synced: boolean): void {
    if (this.#synced === synced) return
    this.#synced = synced
    for (const listener of [...this.#listeners]) listener(synced)
  }

  #setRefusal(refusal: ProtocolError | undefined): void {
    if (this.#refusal === refusal) return
    this.#refusal = refusal
    for (const listener of [...this.#refusalListeners]) listener(refusal)
  }
}
