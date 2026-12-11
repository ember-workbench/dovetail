// The `dovetail` service: one connection and one sync client for the app, with tracked state
// for the components, and the live objects of a room (presence, store feed, documents) that
// stop when their owner is destroyed.
import Service from '@ember/service'
import { tracked } from '@glimmer/tracking'
import { registerDestructor } from '@ember/destroyable'
import { waitForPromise } from '@ember/test-waiters'
import {
  Connection,
  DocSession,
  IndexedDBDocCache,
  IndexedDBDocStorage,
  openDocCacheDB,
  PresenceRoom,
  SyncClient,
  WriteQueue,
  openDovetailDB,
} from '@dovetail-ts/core'
import type {
  ConnectionOptions,
  DeadLetter,
  DocCacheDB,
  DovetailDB,
  LedgerError,
  PresenceRoomOptions,
  PresenceUser,
  StoreSink,
  SyncClientOptions,
} from '@dovetail-ts/core'
import type { DocCache, DocEngine, DocStorage } from '@dovetail-ts/crdt'
import type { ResourceIdentifier, StoreOp } from '@dovetail-ts/protocol'
import { WEBHOOK_ROOM } from '@dovetail-ts/protocol'
import { connectionStatus } from '../status.ts'
import type { ConnectionStatus } from '../status.ts'
import { LiveDoc, LivePresence } from '../live.ts'
import { LiveAudit } from '../audit.ts'
import { LiveAiResponses } from '../ai.ts'
import type { LiveAiResponsesOptions } from '../ai.ts'
import { LiveComments } from '../comments.ts'
import type { LiveCommentsOptions } from '../comments.ts'
import { LiveLock } from '../locks.ts'
import type { LiveLockOptions } from '../locks.ts'
import { LiveJobs } from '../jobs.ts'
import { LiveSupport, LiveSupportInbox } from '../support.ts'
import type { LiveSupportOptions } from '../support.ts'
import { LiveTiles } from '../tiles.ts'
import { LiveWebhooks } from '../webhooks.ts'
import type { LiveWebhooksOptions } from '../webhooks.ts'

/** The presence timings: the options of `PresenceRoom` without the room and the user. */
export type PresenceTimings = Pick<
  PresenceRoomOptions,
  'clock' | 'awayAfter' | 'typingTimeout' | 'pointerThrottle'
>

/** What the host gives to `configure()`. */
export interface DovetailConfig {
  /** Makes a new transport for each attempt: `() => new WebSocketTransport({ url })`. */
  transport: ConnectionOptions['transport']
  /** The auth hook (ADR 0007). The connection calls it before each attempt. */
  getToken?: ConnectionOptions['getToken']
  /** The local user, for presence and for the editor carets. */
  user: PresenceUser
  /**
   * Where the records of the store feed go: `storeSink(store)` of `@dovetail-ts/warp-drive`.
   * Without it, the service has no sync client: no writes, no queue and no dead letters.
   */
  sink?: StoreSink
  /** The write queue. The default is a `WriteQueue` on the IndexedDB database `dbName`. */
  queue?: WriteQueue
  /** Where the local doc updates wait. The default is IndexedDB, in the database `dbName`. */
  docStorage?: DocStorage
  /**
   * The last snapshot of each document, which shows before the sync. `true` keeps it in
   * IndexedDB, in the database `<dbName>-cache`. The default is no cache: the content of a document
   * stays on the device only when the host asks for it.
   */
  docCache?: DocCache | true
  /** The name of the IndexedDB database. The default is `dovetail`. */
  dbName?: string
  /** The other options of the connection: `network`, `clock`, `heartbeatInterval` and more. */
  connection?: Omit<ConnectionOptions, 'transport' | 'getToken'>
  /** The other options of the sync client: `locks`, `channel`, `lockName` and more. */
  sync?: Omit<SyncClientOptions, 'connection' | 'sink' | 'queue'>
  /** The timings of each presence room. */
  presence?: PresenceTimings
  /**
   * The record locks: the URL of the lock endpoint of the server (as `/dovetail/locks`), and
   * `fetch` when the requests do not use the global one. `recordLock()` needs it.
   */
  recordLocks?: Pick<LiveLockOptions, 'url' | 'fetch' | 'clock'>
  /**
   * The comments: the URL of the comment endpoint of the server (as `/dovetail/comments`), and
   * `fetch` when the requests do not use the global one. `comments()` needs it.
   */
  comments?: Pick<LiveCommentsOptions, 'url' | 'fetch'>
  /**
   * The support chat: the URL of the support endpoint of the server (as `/dovetail/support`),
   * and `fetch` when the requests do not use the global one. `support()` and `supportInbox()`
   * need it.
   */
  support?: Pick<LiveSupportOptions, 'url' | 'fetch'>
  /**
   * The streamed AI responses: the URL of the AI endpoint of the server (as `/dovetail/ai`), and
   * `fetch` when the requests do not use the global one. Only the Stop button needs it.
   */
  ai?: Pick<LiveAiResponsesOptions, 'url' | 'fetch'>
  /**
   * The webhook inbox and outbox: the URL of the webhook endpoint of the server (as
   * `/dovetail/webhooks`), and `fetch` when the app has its own. `retry` needs the URL.
   */
  webhooks?: Pick<LiveWebhooksOptions, 'url' | 'fetch'>
}

/** The options of `doc()`. */
export interface DocOptions {
  /** The name of the document in the room. The default is `body`. */
  doc?: string
}

interface Shared<T> {
  value: T
  count: number
}

/** Counts the owners of a shared object, and calls `release` when the last owner goes. */
function hold<T>(
  map: Map<string, Shared<T>>,
  key: string,
  owner: object,
  make: () => T,
  release: (value: T) => void,
): T {
  let entry = map.get(key)
  if (!entry) {
    entry = { value: make(), count: 0 }
    map.set(key, entry)
  }
  entry.count++
  const held = entry
  registerDestructor(owner, () => {
    if (--held.count > 0) return
    map.delete(key)
    release(held.value)
  })
  return held.value
}

export default class DovetailService extends Service {
  /** The state of the connection: `idle`, `connecting`, `open`, `reconnecting`, `offline` or `closed`. */
  @tracked connectionState = 'idle'
  /** True when the device is online. */
  @tracked online = true
  /** The number of writes in the queue. */
  @tracked queued = 0
  /** The writes that the server rejected. */
  @tracked deadLetters: DeadLetter[] = []
  /** The rejected local changes of this tab, which rolled back. */
  @tracked errors: readonly LedgerError[] = []

  connection: Connection | undefined
  sync: SyncClient | undefined
  #config: DovetailConfig | undefined
  #db: Promise<DovetailDB> | undefined
  #cacheDb: Promise<DocCacheDB> | undefined
  #stops: (() => void)[] = []
  #presences = new Map<string, Shared<LivePresence>>()
  #docs = new Map<string, Shared<LiveDoc>>()
  /** The documents that stop. The database closes after them. */
  #closing = new Set<Promise<void>>()

  /** The status that the components show: `online`, `connecting`, `reconnecting` or `offline`. */
  get status(): ConnectionStatus {
    return connectionStatus(this.connectionState, this.online)
  }

  /** The local user. */
  get user(): PresenceUser {
    return this.#configured().user
  }

  /**
   * Makes the connection and connects, then starts the sync client when there is a `sink`.
   * Call it once, for example in the application route.
   */
  async configure(config: DovetailConfig): Promise<void> {
    if (this.#config) throw new Error('Dovetail: the service is already configured.')
    this.#config = config
    const connection = new Connection({
      ...config.connection,
      transport: config.transport,
      ...(config.getToken ? { getToken: config.getToken } : {}),
    })
    this.connection = connection
    const read = () => {
      this.connectionState = connection.state.value
      this.online = connection.isOnline
    }
    this.#stops.push(connection.onStateChange(read))
    read()
    connection.connect()
    if (!config.sink) return
    const sync = new SyncClient({
      ...config.sync,
      connection,
      sink: config.sink,
      queue: config.queue ?? new WriteQueue(await this.#database()),
    })
    this.sync = sync
    this.#stops.push(
      sync.onChange(state => {
        this.queued = state.queued
        this.deadLetters = state.deadLetters
        this.errors = state.errors
      }),
    )
    await sync.start()
  }

  /** Applies `op` at once, and puts it in the queue for `room`. Resolves with the id of the write. */
  write(room: string, op: StoreOp): Promise<string> {
    return this.#sync().write(room, op)
  }

  /** Sends a dead letter again. */
  retry(id: string): Promise<void> {
    return this.#sync().retry(id)
  }

  /** Removes a dead letter and the writes that depend on it. Their changes roll back. */
  discard(id: string): Promise<void> {
    return this.#sync().discard(id)
  }

  /** Puts the store feed of `room` in the store until `owner` is destroyed. */
  subscribe(owner: object, room: string): void {
    registerDestructor(owner, this.#sync().subscribe(room))
  }

  /**
   * The lock of one record, live, until `owner` is destroyed. It gives the lock back then, when
   * the local user has it. A server keeps the locks (`recordLocks`), and `<Dovetail::RecordLock>`
   * shows the lock. Set `recordLocks.url` in `configure()` first.
   */
  recordLock(owner: object, target: ResourceIdentifier): LiveLock {
    const config = this.#configured()
    if (!config.recordLocks)
      throw new Error('Dovetail: set `recordLocks.url` in configure() before recordLock().')
    const live = new LiveLock(this.#connection(), target, {
      ...config.recordLocks,
      userId: config.user.id,
      ...(config.getToken ? { getToken: config.getToken } : {}),
    })
    registerDestructor(owner, () => live.destroy())
    return live
  }

  /**
   * The comments of one record, live, until `owner` is destroyed. A server keeps the comments
   * (`recordComments`), and `<Dovetail::Comments>` shows them. Set `comments.url` in
   * `configure()` first.
   */
  comments(owner: object, target: ResourceIdentifier): LiveComments {
    const config = this.#configured()
    if (!config.comments)
      throw new Error('Dovetail: set `comments.url` in configure() before comments().')
    const live = new LiveComments(this.#connection(), target, {
      ...config.comments,
      userId: config.user.id,
      ...(config.getToken ? { getToken: config.getToken } : {}),
    })
    registerDestructor(owner, () => live.destroy())
    return live
  }

  /**
   * The AI responses of one or more rooms, live, until `owner` is destroyed. A server sends them
   * (`aiResponses`), and `<Dovetail::AiResponse>` shows each one. Set `ai.url` in `configure()`
   * to let a user stop a response.
   */
  aiResponses(owner: object, rooms: string | readonly string[]): LiveAiResponses {
    const config = this.#configured()
    const live = new LiveAiResponses(this.#connection(), rooms, {
      ...config.ai,
      ...(config.getToken ? { getToken: config.getToken } : {}),
    })
    registerDestructor(owner, () => live.destroy())
    return live
  }

  /**
   * The audit events of one or more rooms, live, until `owner` is destroyed. A server records
   * them (`auditTrail`), and `<Dovetail::AuditTrail>` shows them.
   */
  audit(owner: object, rooms: string | readonly string[]): LiveAudit {
    const live = new LiveAudit(this.#connection(), rooms)
    registerDestructor(owner, () => live.destroy())
    return live
  }

  /**
   * The support conversation of the local user, live, until `owner` is destroyed. A server
   * keeps the conversations (`supportChat`), and `<Dovetail::SupportChat>` shows this one. Set
   * `support.url` in `configure()` first.
   */
  support(owner: object): LiveSupport {
    const live = new LiveSupport(this.#connection(), this.#supportOptions('support()'))
    registerDestructor(owner, () => live.destroy())
    return live
  }

  /**
   * The conversations of each customer, live, for a support agent, until `owner` is destroyed.
   * `<Dovetail::SupportInbox>` shows them. The server lets only an agent join (`isAgent`).
   */
  supportInbox(owner: object): LiveSupportInbox {
    const live = new LiveSupportInbox(this.#connection(), this.#supportOptions('supportInbox()'))
    registerDestructor(owner, () => live.destroy())
    return live
  }

  #supportOptions(method: string): LiveSupportOptions {
    const config = this.#configured()
    if (!config.support)
      throw new Error(`Dovetail: set \`support.url\` in configure() before ${method}.`)
    return {
      ...config.support,
      userId: config.user.id,
      ...(config.getToken ? { getToken: config.getToken } : {}),
    }
  }

  /**
   * The tiles of one or more rooms, live, until `owner` is destroyed. A server sets them
   * (`tiles`), and `<Dovetail::TileGrid>` shows them. The room of a dashboard is
   * `tileRoom('sales')` of `@dovetail-ts/protocol`.
   */
  tiles(owner: object, rooms: string | readonly string[]): LiveTiles {
    const live = new LiveTiles(this.#connection(), rooms)
    registerDestructor(owner, () => live.destroy())
    return live
  }

  /**
   * The jobs of one or more rooms, live, until `owner` is destroyed. A server tracks them
   * (`trackJobs`), and `<Dovetail::JobList>` shows them.
   */
  jobs(owner: object, rooms: string | readonly string[]): LiveJobs {
    const live = new LiveJobs(this.#connection(), rooms)
    registerDestructor(owner, () => live.destroy())
    return live
  }

  /**
   * The webhook deliveries of one or more rooms, live, until `owner` is destroyed. A server
   * keeps them (`webhooks`), and `<Dovetail::WebhookLog>` shows them. Set `webhooks.url` in
   * `configure()` to let a user ask for one more attempt.
   */
  webhooks(owner: object, rooms: string | readonly string[] = WEBHOOK_ROOM): LiveWebhooks {
    const config = this.#configured()
    const live = new LiveWebhooks(this.#connection(), rooms, {
      ...config.webhooks,
      ...(config.getToken ? { getToken: config.getToken } : {}),
    })
    registerDestructor(owner, () => live.destroy())
    return live
  }

  /**
   * The presence of `room` until `owner` is destroyed. All owners of a room share one presence
   * room. When a `doc()` of the room exists, the presence uses the awareness of its document,
   * so call `doc()` first for a room with a document.
   */
  presence(owner: object, room: string): LivePresence {
    return hold(
      this.#presences,
      room,
      owner,
      () => {
        const config = this.#configured()
        const doc = [...this.#docs.values()].find(entry => entry.value.room === room)?.value
        const options: PresenceRoomOptions = doc
          ? { ...config.presence, user: config.user, awareness: doc.handle.awareness }
          : { ...config.presence, user: config.user, connection: this.#connection(), room }
        return new LivePresence(room, new PresenceRoom(options))
      },
      live => live.destroy(),
    )
  }

  /**
   * A CRDT document of `room` (`engine.create()`), synced by a `DocSession` until `owner` is
   * destroyed. The local updates wait in `docStorage` until the server has them.
   */
  doc(owner: object, room: string, engine: DocEngine, options: DocOptions = {}): LiveDoc {
    const name = options.doc ?? 'body'
    return hold(
      this.#docs,
      `${room}\n${name}`,
      owner,
      () => {
        const config = this.#configured()
        const connection = this.#connection()
        const handle = engine.create()
        // The session listens to the document at once, so an edit before the database opens
        // waits in the storage and is not lost.
        const storage = config.docStorage ?? new IndexedDBDocStorage(this.#database())
        const cache =
          config.docCache === true ? new IndexedDBDocCache(this.#cacheDatabase()) : config.docCache
        const session = new DocSession({
          connection,
          room,
          doc: name,
          handle,
          storage,
          ...(cache ? { cache } : {}),
        })
        return new LiveDoc(room, handle, () => Promise.resolve(session))
      },
      live => {
        const closing = live.destroy()
        this.#closing.add(closing)
        void closing.finally(() => this.#closing.delete(closing))
      },
    )
  }

  willDestroy(): void {
    super.willDestroy()
    for (const stop of this.#stops.splice(0)) stop()
    const sync = this.sync
    const connection = this.connection
    const db = this.#db
    const cacheDb = this.#cacheDb
    // `stop()` waits for the queue reads, and the documents for their storage writes, so the
    // database can close after them.
    void waitForPromise(
      (async () => {
        await sync?.stop()
        for (const { value } of this.#docs.values()) this.#closing.add(value.destroy())
        await Promise.allSettled([...this.#closing])
        connection?.close()
        ;(await db)?.close()
        ;(await cacheDb)?.close()
      })(),
    )
  }

  #configured(): DovetailConfig {
    if (!this.#config) throw new Error('Dovetail: call `configure()` on the service first.')
    return this.#config
  }

  #connection(): Connection {
    if (!this.connection) throw new Error('Dovetail: call `configure()` on the service first.')
    return this.connection
  }

  #sync(): SyncClient {
    if (!this.sync) throw new Error('Dovetail: give a `sink` to `configure()` to write.')
    return this.sync
  }

  #database(): Promise<DovetailDB> {
    this.#db ??= openDovetailDB(this.#config?.dbName)
    return this.#db
  }

  /** The cache database is apart from the queue, so a delete at a logout keeps the queued writes. */
  #cacheDatabase(): Promise<DocCacheDB> {
    this.#cacheDb ??= openDocCacheDB(`${this.#config?.dbName ?? 'dovetail'}-cache`)
    return this.#cacheDb
  }
}

declare module '@ember/service' {
  interface Registry {
    dovetail: DovetailService
  }
}
