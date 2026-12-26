// The sync of one CRDT document in a room (protocol "Documents", ADR 0015). It joins the room,
// runs the doc sync, sends the local updates, applies the remote ones, and keeps each local
// update in a DocStorage until the server has it.
import { applySyncStep, syncStep1 } from '@dovetail-ts/crdt'
import type { DocCache, DocHandle, DocStorage } from '@dovetail-ts/crdt'
import { fromBase64, toBase64 } from '@dovetail-ts/protocol'
import type { DocSyncMessage } from '@dovetail-ts/protocol'
import { linkAwareness } from './awareness-link'
import type { Timers } from './backoff'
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
   * applies it before the sync, and saves a new one when it is synced and at `destroy()`.
   */
  cache?: DocCache
  /** The timers of the awareness renewal. The default is the global scope. */
  clock?: Timers
  /** The time in ms between two sends of the local awareness state. Default 15 000. */
  awarenessRenewal?: number
}

/** The origin of the updates from the server and from the storage. They are not sent again. */
const REMOTE = Symbol('dovetail:remote')

/**
 * Syncs one document of a room with the server. Call `start()` once, and `destroy()` at the
 * end. The room awareness goes to `handle.awareness`.
 *
 * Each local update goes to the storage, and to the server when the room is joined. After each
 * join, the session sends step 1 and each stored update, and then a ping. The server handles
 * the messages of a connection in order, so at the pong it has the updates: the session
 * clears the storage and is `synced`.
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
  #live = false
  /** True after `start()` applied the cache, so a save does not replace it with less. */
  #loaded = false
  /** The count of local updates. A clear waits until no update came during the ping. */
  #appended = 0
  /** The local updates that the storage could not keep. They go again after the next join. */
  #unsaved: Uint8Array[] = []
  #destroyed = false
  #confirming = false
  #again = false
  /** The storage calls, in order. */
  #chain: Promise<unknown> = Promise.resolve()
  #listeners = new Set<(synced: boolean) => void>()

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
      connection.onJoin(room, () => void this.#joined()),
      connection.onStateChange(() => {
        if (connection.isOpen) return
        this.#live = false
        this.#setSynced(false)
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
    this.#saveSnapshot()
    this.#live = false
    this.#destroyed = true
    for (const stop of this.#stops.splice(0).reverse()) stop()
    this.#listeners.clear()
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

  async #joined(): Promise<void> {
    this.#live = true
    const step = syncStep1(this.handle)
    if (step.step === 1) {
      this.#sendMessage({
        type: 'doc-sync',
        room: this.room,
        doc: this.doc,
        step: 1,
        stateVector: toBase64(step.stateVector),
      })
    }
    await this.#confirm(async () => {
      // An append that waits can still fail.
      await this.#chain
      for (const update of this.#unsaved) this.#send(update)
      const stored = await this.#store(() => this.#storage.load(this.room, this.doc))
      for (const update of stored) this.#send(update)
    })
  }

  #onSync(message: DocSyncMessage): void {
    if (message.room !== this.room || message.doc !== this.doc) return
    if (message.step === 2) {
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

  /**
   * Runs `flush`, then pings. At the pong the server has each update that was sent, so the
   * storage clears when no local update came in the meantime.
   */
  async #confirm(flush?: () => Promise<void>): Promise<void> {
    if (this.#confirming && !flush) {
      this.#again = true
      return
    }
    this.#confirming = true
    try {
      do {
        this.#again = false
        const count = this.#appended
        await flush?.()
        flush = undefined
        await this.connection.ping()
        if (!this.#live) return
        if (count === this.#appended) {
          await this.#store(() => this.#storage.clear(this.room, this.doc))
          if (count === this.#appended) {
            this.#unsaved = []
            this.#setSynced(true)
            this.#saveSnapshot()
          }
        }
      } while (this.#again)
    } catch {
      // The connection closed. The next join sends the stored updates again.
    } finally {
      this.#confirming = false
    }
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
    if (!cache || !this.#loaded) return
    // The cache is not the source of truth, so a failed save is not an error.
    this.#store(() => cache.save(this.room, this.doc, this.handle.snapshot())).catch(() => {})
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
}
