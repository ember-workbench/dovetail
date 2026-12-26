// The file outbox (ADR 0044). It keeps files in IndexedDB until the sender of the app sends them.
// Each tab has one. The leader tab (Web Locks) sends the files, one at a time, and tells the other
// tabs about each change over a BroadcastChannel.
import { backoffDelay } from './backoff'
import type { BackoffOptions, Timers } from './backoff'
import { Emitter } from './emitter'
import { browserNetwork } from './network'
import type { NetworkSignal } from './network'
import { OutboxStore } from './outbox-db'
import type { OutboxDB, OutboxFile, OutboxFileError } from './outbox-db'
import { countsOf, entriesOf, progressOf, sentFile } from './outbox-state'
import type { ActiveSend, OutboxState, SentFile } from './outbox-state'
import { browserChannel, browserLocks } from './tabs'
import type { ChannelLike, LockManagerLike } from './tabs'

/** What the sender gets: the file with its data. */
export interface OutboxUpload extends OutboxFile {
  blob: Blob
}

export interface SendContext {
  /** Aborts when the user discards the file, and when the outbox stops. */
  signal: AbortSignal
  /** Tells the outbox the number of bytes that are sent. */
  onProgress(loaded: number): void
}

/**
 * Sends one file. The file leaves the outbox when the promise resolves. An error with a `status`
 * of 400 to 499 makes the file dead. After each other error, the outbox calls the sender again
 * after a backoff. The outbox waits for the promise, so the sender must have a timeout.
 */
export type FileSender = (file: OutboxUpload, context: SendContext) => Promise<unknown>

export interface FileOutboxOptions {
  /** The database: `await openOutboxDB()`. */
  db: OutboxDB
  send: FileSender
  /** The Web Locks that choose the leader tab. The default is `navigator.locks`. */
  locks?: LockManagerLike
  /** The channel to the other tabs. The default is a BroadcastChannel with the database name. */
  channel?: ChannelLike
  /** The name of the leader lock. The default is the name of the database. */
  lockName?: string
  /** The online state of the device. The default is `browserNetwork()`. */
  network?: NetworkSignal
  /** The timers of the retry backoff. The default is the global scope. */
  clock?: Timers
  random?: () => number
  backoff?: BackoffOptions
}

/** The options of `add()`. */
export interface AddFilesOptions {
  /** The batch of the files. The default is a new batch for each `add()`. */
  batch?: string
  /** The name of the files. The default is the name of each `File`, or an empty text. */
  name?: string
  /** Data that the sender needs. IndexedDB must be able to store it. */
  meta?: Record<string, unknown>
}

/** The messages between tabs. Each tab also applies its own messages. */
type TabMessage =
  | { type: 'changed' }
  | { type: 'active'; active: ActiveSend | undefined }
  | { type: 'sent'; file: SentFile; drained: boolean }
  | { type: 'dead'; file: OutboxFile }
  | { type: 'discarded'; id: string; batch: string; drained: boolean }

/** A random id. `crypto.randomUUID` is not there on a page with no HTTPS. */
function newId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

/** The browser has the record of a file, but not its data. A retry cannot help. */
class LostBlobError extends Error {}

/** Why `error` makes a file dead, or undefined when a retry can help. */
function fatal(error: unknown): OutboxFileError | undefined {
  const { status, message } = (error ?? {}) as { status?: unknown; message?: unknown }
  const text = typeof message === 'string' ? message : ''
  if (error instanceof LostBlobError) return { message: text }
  if (typeof status !== 'number' || status < 400 || status > 499) return undefined
  return { status, message: text }
}

/** Ends with `work`, or rejects when `signal` aborts first. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  const aborted = new Promise<never>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  return Promise.race([work, aborted])
}

/** Keeps files in IndexedDB, and gives them to the sender of the app until each one is sent. */
export class FileOutbox {
  readonly #options: FileOutboxOptions
  readonly #store: OutboxStore
  readonly #channel: ChannelLike | undefined
  readonly #network: NetworkSignal
  readonly #clock: Timers
  readonly #changes = new Emitter<OutboxState>()
  readonly #sentEvents = new Emitter<SentFile>()
  readonly #deadEvents = new Emitter<OutboxFile>()
  readonly #drainedEvents = new Emitter<{ batch: string }>()
  #files: readonly OutboxFile[] = []
  #sent: readonly SentFile[] = []
  #active: ActiveSend | undefined
  #leader = false
  #stopped = false
  #state: OutboxState
  #stops: (() => void)[] = []
  #release: (() => void) | undefined
  /** The send of this tab. */
  #sending: { id: string; controller: AbortController } | undefined
  /** The files that wait for their backoff, each with its timer. */
  #resting = new Map<string, unknown>()
  /** The files that the sender sent, but that IndexedDB did not remove yet. */
  #delivered = new Set<string>()
  #draining = false
  #again = false
  /** The storage work in progress. `stop()` waits for it. */
  #busy = new Set<Promise<unknown>>()

  constructor(options: FileOutboxOptions) {
    this.#options = options
    this.#store = new OutboxStore(options.db)
    this.#channel = 'channel' in options ? options.channel : browserChannel(options.db.name)
    this.#network = options.network ?? browserNetwork()
    this.#clock = options.clock ?? globalThis
    this.#state = this.#read()
  }

  /** The current state. */
  get state(): OutboxState {
    return this.#state
  }

  /** Calls `listener` after each change of the state. Returns a function that stops it. */
  onChange(listener: (state: OutboxState) => void): () => void {
    return this.#changes.on(listener)
  }

  /** Calls `listener` in each tab when a file is sent. Returns a function that stops it. */
  onSent(listener: (file: SentFile) => void): () => void {
    return this.#sentEvents.on(listener)
  }

  /** Calls `listener` in each tab when a file is dead. Returns a function that stops it. */
  onDead(listener: (file: OutboxFile) => void): () => void {
    return this.#deadEvents.on(listener)
  }

  /**
   * Calls `listener` in each tab when the last file of a batch leaves the outbox: sent or
   * discarded. A dead file is in the outbox. Returns a function that stops it.
   */
  onBatchDrained(listener: (event: { batch: string }) => void): () => void {
    return this.#drainedEvents.on(listener)
  }

  /** Reads the files of an earlier page, and asks for the leader lock. Call it once. */
  async start(): Promise<void> {
    this.#channel?.addEventListener('message', event => this.#apply(event.data as TabMessage))
    this.#stops.push(this.#network.subscribe(() => this.#networkChanged()))
    const locks = this.#options.locks ?? browserLocks()
    void locks.request(
      this.#options.lockName ?? this.#options.db.name,
      () =>
        new Promise<void>(release => {
          if (this.#stopped) return release()
          this.#leader = true
          this.#release = release
          // The old leader is gone, and so is its send.
          this.#active = undefined
          this.#publish()
          this.#drain()
        }),
    )
    await this.#refresh()
  }

  /**
   * Stops this tab: it aborts its send, waits for the storage work, and then gives the leader lock
   * to another tab. After it, the host can close the database. The files stay in the outbox.
   */
  async stop(): Promise<void> {
    this.#stopped = true
    this.#sending?.controller.abort()
    for (const stop of this.#stops.splice(0)) stop()
    this.#endRests()
    while (this.#busy.size > 0) await Promise.allSettled([...this.#busy])
    this.#leader = false
    this.#release?.()
    this.#channel?.close()
  }

  /**
   * Saves files, and resolves when IndexedDB has them. The outbox saves all of them, or none. It
   * rejects with an `OutboxQuotaError` when the storage is full.
   */
  async add(blobs: Blob | readonly Blob[], options: AddFilesOptions = {}): Promise<OutboxFile[]> {
    const batch = options.batch ?? newId()
    const items = (blobs instanceof Blob ? [blobs] : blobs).map(blob => ({
      blob,
      file: {
        id: newId(),
        batch,
        name: options.name ?? (blob instanceof File ? blob.name : ''),
        type: blob.type,
        size: blob.size,
        attempts: 0,
        ...(options.meta ? { meta: options.meta } : {}),
      },
    }))
    const added = await this.#track(this.#store.add(items))
    await this.#changed()
    return added
  }

  /** The data of a file in the outbox, for example for a preview. */
  blob(id: string): Promise<Blob | undefined> {
    return this.#track(this.#store.blob(id))
  }

  /** Sends a dead file again. */
  async retry(id: string): Promise<void> {
    await this.#track(
      this.#store.update(id, file => {
        if (!file.error) return file
        const { error: _error, ...rest } = file
        return { ...rest, attempts: 0 }
      }),
    )
    await this.#changed()
  }

  /** Removes a file in any state. When a tab sends it now, the send aborts. */
  async discard(id: string): Promise<void> {
    const removed = await this.#track(this.#store.remove(id))
    if (!removed) return
    const { file, drained } = removed
    this.#announce({ type: 'discarded', id, batch: file.batch, drained })
    await this.#refresh()
  }

  async #changed(): Promise<void> {
    this.#announce({ type: 'changed' })
    await this.#refresh()
  }

  /** Tells the other tabs, and applies the message in this tab. */
  #announce(message: TabMessage): void {
    this.#channel?.postMessage(message)
    this.#apply(message)
  }

  #apply(message: TabMessage): void {
    switch (message.type) {
      case 'active':
        this.#active = message.active
        this.#publish()
        return
      case 'sent':
        this.#sent = [...this.#sent, message.file]
        this.#gone(message.file, message.drained, () => this.#sentEvents.emit(message.file))
        break
      case 'discarded':
        if (this.#sending?.id === message.id) this.#sending.controller.abort()
        this.#gone(message, message.drained)
        break
      case 'dead':
        this.#files = this.#files.map(file => (file.id === message.file.id ? message.file : file))
        this.#publish()
        this.#deadEvents.emit(message.file)
        break
      case 'changed':
        this.#drain()
        break
    }
    void this.#refresh()
  }

  /** A file left the outbox. */
  #gone(file: { id: string; batch: string }, drained: boolean, event?: () => void): void {
    this.#files = this.#files.filter(({ id }) => id !== file.id)
    this.#publish()
    event?.()
    if (drained) this.#drainedEvents.emit({ batch: file.batch })
  }

  #read(): OutboxState {
    const files = entriesOf(this.#files, this.#active)
    return {
      online: this.#network.isOnline,
      leader: this.#leader,
      files,
      sent: this.#sent,
      counts: countsOf(files, this.#sent.length),
      progress: progressOf(files, this.#sent),
    }
  }

  #publish(): void {
    if (this.#stopped) return
    this.#state = this.#read()
    this.#changes.emit(this.#state)
  }

  async #refresh(): Promise<void> {
    if (this.#stopped) return
    this.#files = await this.#track(this.#store.list())
    this.#publish()
  }

  /** Keeps `work` in the busy set until it ends, so `stop()` waits for it. */
  #track<T>(work: Promise<T>): Promise<T> {
    this.#busy.add(work)
    void work.finally(() => this.#busy.delete(work)).catch(() => {})
    return work
  }

  #networkChanged(): void {
    this.#publish()
    if (!this.#network.isOnline) return
    this.#endRests()
    this.#drain()
  }

  #endRests(): void {
    for (const timer of this.#resting.values()) this.#clock.clearTimeout(timer)
    this.#resting.clear()
  }

  /** Does not send `file` until its backoff ends. */
  #rest(id: string, attempts: number): void {
    if (this.#stopped) return
    const { backoff, random } = this.#options
    const wake = () => {
      this.#resting.delete(id)
      this.#drain()
    }
    const delay = backoffDelay(Math.max(0, attempts - 1), backoff, random)
    this.#resting.set(id, this.#clock.setTimeout(wake, delay))
  }

  get #canSend(): boolean {
    return this.#leader && !this.#stopped && this.#network.isOnline
  }

  /** Starts the send loop. When it runs, it runs one more time at its end. */
  #drain(): void {
    this.#again = true
    if (this.#draining || !this.#canSend) return
    this.#draining = true
    void this.#track(this.#loop())
      .catch((error: unknown) => console.error(error))
      .finally(() => {
        this.#draining = false
        if (this.#again) this.#drain()
      })
  }

  async #loop(): Promise<void> {
    this.#again = false
    while (this.#canSend) {
      const files = await this.#store.list()
      const next = files.find(file => !file.error && !this.#resting.has(file.id))
      if (!next || !this.#canSend) return
      await this.#process(next)
    }
  }

  /** Sends one file, and does what the result needs. */
  async #process(file: OutboxFile): Promise<void> {
    const controller = new AbortController()
    this.#sending = { id: file.id, controller }
    this.#announce({ type: 'active', active: { id: file.id, loaded: 0 } })
    try {
      if (!this.#delivered.has(file.id)) await this.#send(file, controller.signal)
      this.#delivered.add(file.id)
      const removed = await this.#store.remove(file.id)
      this.#delivered.delete(file.id)
      this.#sending = undefined
      if (removed) {
        this.#announce({ type: 'sent', file: sentFile(file), drained: removed.drained })
      }
    } catch (error) {
      this.#sending = undefined
      if (!controller.signal.aborted) await this.#failed(file, error)
    } finally {
      this.#announce({ type: 'active', active: undefined })
    }
  }

  async #send(file: OutboxFile, signal: AbortSignal): Promise<void> {
    const blob = await this.#store.blob(file.id)
    if (!blob) throw new LostBlobError('The browser does not have the data of this file.')
    signal.throwIfAborted()
    const onProgress = (loaded: number) => {
      if (this.#sending?.controller.signal !== signal || signal.aborted) return
      const active = { id: file.id, loaded: Math.min(file.size, Math.max(0, loaded)) }
      this.#announce({ type: 'active', active })
    }
    // An async function, so a sender that throws gives a rejected promise.
    const sending = (async () => this.#options.send({ ...file, blob }, { signal, onProgress }))()
    await untilAborted(sending, signal)
  }

  async #failed(file: OutboxFile, error: unknown): Promise<void> {
    // The sender sent the file, so this is an error of IndexedDB. Only the remove runs again.
    const delivered = this.#delivered.has(file.id)
    if (delivered) console.error(error)
    const reason = delivered ? undefined : fatal(error)
    // The file rests also when IndexedDB cannot count the attempt, so the loop does not spin.
    if (!reason) this.#rest(file.id, file.attempts + 1)
    const changed = await this.#store.update(file.id, old =>
      reason ? { ...old, error: reason } : { ...old, attempts: old.attempts + 1 },
    )
    if (reason && changed) this.#announce({ type: 'dead', file: changed })
    else await this.#refresh()
  }
}
