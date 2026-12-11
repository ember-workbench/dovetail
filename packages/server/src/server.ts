// The core of the Node server: sessions, rooms, the store feed, the doc relay, awareness and
// notifications. It takes a ServerTransport for each connection, so the WebSocket endpoint,
// the SSE endpoint and the in-page FakeHub use the same logic (ADR 0012).
import {
  DEFAULT_LIMITS,
  NOTIFICATION_TYPE,
  SIGNAL_VERSION,
  SUPPORTED_VERSIONS,
  fromBase64,
  isUserRoom,
  negotiateVersion,
  parseMessage,
  toBase64,
  userRoom,
} from '@dovetail-ts/protocol'
import type {
  ClientMessage,
  ErrorCode,
  IceServer,
  JsonApiDocument,
  JsonApiError,
  JsonObject,
  Limits,
  NotificationResource,
  ResourceIdentifier,
  ServerMessage,
  ServerTransport,
  SignalMessage,
  StoreOp,
  WriteMessage,
} from '@dovetail-ts/protocol'
import type { BusMessage, ServerBus } from './bus'
import { MemoryDocPersistence, MemoryNotificationStore, TooLargeError } from './stores'
import type { DocPersistence, NotificationChanges, NotificationStore } from './stores'

/** A user, as the host `authenticate` hook gives it. */
export interface User {
  id: string
}

/** The actions that the host `authorize` hook decides (ADR 0007). */
export type RoomAction = 'join' | 'write'

/** The answer of `handleWrite`: an ack (with the server document), or a reject with a 4xx status. */
export type WriteResult =
  { ok: true; document?: JsonApiDocument } | { ok: false; status: number; errors: JsonApiError[] }

export interface WriteContext<U extends User = User> {
  user: U | null
  session: string
  /** The id of the write. A resend after a reconnect has the same id, so a host can skip it. */
  id: string
  room: string
  op: StoreOp
}

/** The origin of the doc updates that the server makes (`writeDoc`, `changeDoc`). */
export const SERVER_ORIGIN = 'server'

/**
 * The part of a `DocHandle` of `@dovetail-ts/crdt` that `changeDoc` uses. The server has no
 * dependency on the CRDT packages, so it names only these methods.
 */
export interface ServerDocHandle {
  applyUpdate(update: Uint8Array, origin?: unknown): void
  encodeStateVector(): Uint8Array
  encodeUpdate(stateVector?: Uint8Array): Uint8Array
  onUpdate(listener: (update: Uint8Array, origin: unknown) => void): () => void
  destroy(): void
}

/** Where a doc update goes, for `validateUpdate`. */
export interface UpdateContext<U extends User = User> {
  user: U | null
  session: string
  room: string
  doc: string
}

export interface ServerLimits extends Limits {
  /** The rooms that one connection can join. Default 100. */
  maxRooms: number
  /** The feed ops that each room keeps for a join with `since`. Default 1000. */
  feedHistory: number
  /** The bytes (of JSON) of the feed ops that each room keeps. Default 1 MiB. */
  feedHistoryBytes: number
  /** The time in ms after which the server forgets a room with no members. Default 600000. */
  roomIdleMs: number
  /** The open connections. A new one over it closes with 1013. Default 10000. */
  maxConnections: number
  /** The frames of one connection that wait for the frame in work. Default 1000. */
  maxQueue: number
  /** The frames per second of one connection (a burst of the same size is allowed). Default 200. */
  maxMessagesPerSecond: number
  /** The time in ms for the `hello` of a new connection. Default 10000. */
  helloTimeoutMs: number
  /** The time in ms between two WebSocket pings. A socket with no pong closes. Default 30000. */
  pingMs: number
  /** The bytes that wait in the send buffer of a connection. Over it, it closes with 1013. Default 4 MiB. */
  maxBufferedBytes: number
  /** The UTF-8 bytes of the JSON of the `data` of one signal (ADR 0033). Default 16 384. */
  maxSignalBytes: number
  /** The signals per second of one connection. Default 20. */
  maxSignalsPerSecond: number
  /** The signals that one connection can send at once, before the rate applies. Default 60. */
  signalBurst: number
}

/** The timers of the server. A FakeClock of `@dovetail-ts/test-support` fits. */
export interface ServerClock {
  now(): number
  setTimeout(run: () => void, ms: number): unknown
  clearTimeout(id: unknown): void
}

export interface DovetailServerOptions<U extends User = User> {
  /**
   * Gives the user of a `hello` token, or null to refuse it. Without it, each user is null. The
   * server refuses a missing or blank token before it calls this hook, unless `allowAnonymous`.
   */
  authenticate?(token: string | undefined): U | null | Promise<U | null>
  /** Gives a missing or blank token to `authenticate` as `undefined`. Default false. */
  allowAnonymous?: boolean
  /**
   * Decides each join and each write. Only `true` allows. Without it, each one is allowed, and
   * the server warns at the start when it has `authenticate`.
   */
  authorize?(user: U | null, room: string, action: RoomAction): boolean | Promise<boolean>
  /**
   * Checks an awareness state before the relay: gives the state to relay (the same or a new one),
   * or false to refuse it with `forbidden`. Without it, the server sets `state.user.id` to the
   * id of the user of the session, when the session has a user and `state.user` is an object.
   */
  authorizeAwareness?(
    user: U | null,
    room: string,
    state: JsonObject,
  ): JsonObject | false | Promise<JsonObject | false>
  /** Gets each warning of the server. Default: `console.warn`. */
  onWarning?(message: string): void
  /** Applies a write. Without it, the server acks each write and feeds the op as it is. */
  handleWrite?(write: WriteContext<U>): WriteResult | Promise<WriteResult>
  /** Where the doc updates stay. Default: memory. */
  docs?: DocPersistence
  /**
   * Merges doc updates (for example `Y.mergeUpdates`), so a doc sync sends one step 2. When it
   * throws, the error goes to `onError` and the sync sends the stored updates one by one.
   */
  mergeUpdates?(updates: Uint8Array[]): Uint8Array
  /**
   * Checks a doc update before the server stores and relays it. False (or an exception) refuses
   * it with an `invalid-message` error. Without it, the server stores each update.
   */
  validateUpdate?(update: Uint8Array, context: UpdateContext<U>): boolean | Promise<boolean>
  /** Where the notifications stay. Default: memory. */
  notifications?: NotificationStore
  limits?: Partial<ServerLimits>
  /** The time in ms after which an awareness state with no update goes. Default 30000. */
  awarenessTimeout?: number
  clock?: ServerClock
  /** Gets each exception of a hook. The client gets only a safe `internal` error. */
  onError?(error: unknown): void
  /** Called once when a connection closes, with the rooms that the session had joined. */
  onSessionEnd?(session: SessionInfo<U>): void | Promise<void>
  /**
   * Carries the changes of the rooms to the other servers of the app (ADR 0027). Give the same
   * `docs` and `notifications` stores to each server. Default: none, for one server.
   */
  bus?: ServerBus
  /**
   * Turns on the `signal` frame (protocol version 2, ADR 0033), for calls between peers. True
   * allows signals in each room. A function decides each signal: only `true` allows, and the
   * server refuses the others with `forbidden`. Default: off, and the server speaks version 1
   * only. The server relays a signal only to the one target in the room, and does not store it.
   * A signal does not go on the bus.
   */
  signals?: boolean | ((user: U | null, room: string) => boolean | Promise<boolean>)
  /**
   * Gives the STUN and TURN servers of a session of version 2, for `welcome.iceServers`. It runs
   * once for each connection, after `authenticate`. `turnCredentials` makes TURN credentials.
   * An exception goes to `onError`, and the welcome has no ICE servers.
   */
  iceServers?(user: U | null): IceServer[] | Promise<IceServer[]>
}

/**
 * A rule of a module for its own rooms. `true` allows and `false` refuses, and the host
 * `authorize` hook is not asked. `undefined` is for a room that the module does not know.
 */
export type RoomGuard<U extends User = User> = (
  user: U | null,
  room: string,
  action: RoomAction,
) => boolean | undefined | Promise<boolean | undefined>

/** A session that ended: its id (as in the `welcome`), its user and the rooms it had joined. */
/**
 * Gives the documents that are the state of a room now. The user is the user of the member that
 * joins, or null. A provider gives nothing for a room that it does not know.
 */
export type SnapshotProvider<U extends User = User> = (
  room: string,
  user: U | null,
) =>
  | readonly JsonApiDocument[]
  | null
  | undefined
  | Promise<readonly JsonApiDocument[] | null | undefined>

export interface SessionInfo<U extends User = User> {
  id: string
  user: U | null
  rooms: string[]
}

/** The fields of a new notification. The server sets the times. */
export interface NotifyPayload {
  verb: string
  actor: ResourceIdentifier
  target: ResourceIdentifier
  /** Default: a random UUID. */
  id?: string
  /** More attributes, as a `body` or a `url`. */
  attributes?: JsonObject
}

const SYSTEM_CLOCK: ServerClock = {
  now: () => Date.now(),
  setTimeout: (run, ms) => {
    const timer = setTimeout(run, ms)
    // A server timer must not keep a Node process alive. A browser timer has no unref.
    ;(timer as { unref?: () => void }).unref?.()
    return timer
  },
  clearTimeout: id => clearTimeout(id as ReturnType<typeof setTimeout>),
}

class Session<U extends User> {
  version: number | undefined
  closed = false
  user: U | null = null
  rooms = new Set<string>()
  queue = Promise.resolve()
  /** The frames in the queue. */
  pending = 0
  /** The rate limit: the frames that the connection can send now, and the time of the count. */
  tokens = 0
  counted = 0
  /** The rate limit of the signals, as `tokens` and `counted`. */
  signalTokens = 0
  signalCounted = 0
  helloTimer: unknown

  constructor(
    readonly id: string,
    readonly transport: ServerTransport,
  ) {}

  /**
   * The feed messages of each room whose snapshot the server reads now. They go out after the
   * snapshot, so a change that comes during the read is not lost under the older snapshot.
   */
  held = new Map<string, ServerMessage[]>()

  send(message: ServerMessage): void {
    const waiting = message.type === 'feed' ? this.held.get(message.room) : undefined
    if (waiting) waiting.push(message)
    else this.sendNow(message)
  }

  sendNow(message: ServerMessage): void {
    if (this.transport.isOpen) this.transport.send(message)
  }
}

class Room<U extends User> {
  /**
   * The end of each cursor: empty, or a dot and the id of the server when it has a bus. Thus a
   * server replays only after its own cursors.
   */
  constructor(readonly tag: string) {}

  members = new Set<Session<U>>()
  /** The members by session id, for the target of a signal. */
  bySession = new Map<string, Session<U>>()
  /** The seq of the last op. 0 until the first op. */
  seq = 0
  /** The seq before the first op. It comes from the clock, so it is above each earlier seq. */
  base = 0
  /** The seq of the last op that the log dropped. A join can replay only after it. */
  floor = 0
  log: { seq: number; op: StoreOp; bytes: number }[] = []
  bytes = 0
  idle: unknown
  awareness = new Map<Session<U>, { state: JsonObject; timer: unknown }>()
  /** The timer of each awareness state of a client of another server. */
  remote = new Map<string, unknown>()

  get cursor(): string {
    return this.cursorAt(this.seq)
  }

  cursorAt(seq: number): string {
    return `c${seq}${this.tag}`
  }

  /** The seq of a cursor of this room, or null when the cursor is not one of this server. */
  seqOf(cursor: string): number | null {
    const match = /^c(\d+)(\.[a-z0-9]+)?$/.exec(cursor)
    return match && (match[2] ?? '') === this.tag ? Number(match[1]) : null
  }

  /** True when the log has each op after the cursor `since`. */
  canReplay(since: string): boolean {
    const after = this.seqOf(since)
    if (after === null || after > this.seq) return false
    return after >= this.floor || (after === 0 && this.floor === this.base)
  }
}

/** A refusal that goes to the client as an `error` message. */
class Refusal extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message)
  }
}

const refId = (message: ClientMessage) => ('id' in message ? { ref: message.id } : {})

/** True when the document has a notification resource, in `data` or in `included`. */
const hasNotification = (document: JsonApiDocument) =>
  [document.data, document.included].flat().some(r => r?.type === NOTIFICATION_TYPE)

export class DovetailServer<U extends User = User> {
  readonly limits: ServerLimits
  readonly notifications: NotificationStore
  readonly #options: DovetailServerOptions<U>
  readonly #snapshots = new Set<SnapshotProvider<U>>()
  readonly #guards = new Set<RoomGuard<U>>()
  readonly #docs: DocPersistence
  readonly #clock: ServerClock
  readonly #rooms = new Map<string, Room<U>>()
  readonly #sessions = new Set<Session<U>>()
  /** The highest seq of this process, so a new room never gives a cursor again. */
  #highest = 0
  /** Stops the listener of the bus. */
  readonly #unsubscribe: (() => void) | undefined
  /** The id of this server on the bus. */
  readonly id = crypto.randomUUID().replaceAll('-', '').slice(0, 12)

  constructor(options: DovetailServerOptions<U> = {}) {
    this.#options = options
    this.limits = {
      ...DEFAULT_LIMITS,
      maxRooms: 100,
      feedHistory: 1000,
      feedHistoryBytes: 1024 * 1024,
      roomIdleMs: 600_000,
      maxConnections: 10_000,
      maxQueue: 1000,
      maxMessagesPerSecond: 200,
      helloTimeoutMs: 10_000,
      pingMs: 30_000,
      maxBufferedBytes: 4 * 1024 * 1024,
      maxSignalBytes: 16_384,
      maxSignalsPerSecond: 20,
      signalBurst: 60,
      ...options.limits,
    }
    this.notifications = options.notifications ?? new MemoryNotificationStore()
    this.#docs = options.docs ?? new MemoryDocPersistence()
    this.#clock = options.clock ?? SYSTEM_CLOCK
    if (options.authenticate && !options.authorize) {
      ;(options.onWarning ?? console.warn)(
        'dovetail: the server has no authorize hook, so each user can join and write each room.',
      )
    }
    this.#unsubscribe = options.bus?.subscribe(message => this.#fromBus(message))
  }

  /** The bus of the server, or undefined. The SSE routes send their frames on it (ADR 0028). */
  get bus(): ServerBus | undefined {
    return this.#options.bus
  }

  /** The open connections. */
  get connections(): number {
    return this.#sessions.size
  }

  /** The rooms that the server keeps in memory. */
  get rooms(): number {
    return this.#rooms.size
  }

  /** Serves one connection. The transport must parse each frame with parseMessage. */
  accept(transport: ServerTransport): void {
    if (this.#sessions.size >= this.limits.maxConnections) {
      transport.close(1013, 'too many connections')
      return
    }
    const session = new Session<U>(`s-${crypto.randomUUID()}`, transport)
    this.#sessions.add(session)
    session.tokens = this.limits.maxMessagesPerSecond
    session.counted = this.#clock.now()
    session.signalTokens = this.limits.signalBurst
    session.signalCounted = session.counted
    session.helloTimer = this.#clock.setTimeout(() => {
      if (session.version === undefined) transport.close(1008, 'no hello')
    }, this.limits.helloTimeoutMs)
    transport.onMessage(message => {
      if (session.pending >= this.limits.maxQueue || !this.#take(session)) {
        // A doc update has no id, so the client cannot know that it was dropped: close, and the
        // reconnect syncs the doc again. Awareness goes again by itself, so the server drops it.
        if (message.type === 'doc-update' || message.type === 'doc-sync')
          return transport.close(1013, 'rate limited')
        session.send({
          type: 'error',
          ...refId(message),
          code: 'rate-limited',
          message: 'Slow down.',
        })
        return
      }
      session.pending++
      session.queue = session.queue
        .then(() => this.#handle(session, message))
        .catch(error => this.#fail(session, message, error))
        .then(() => void session.pending--)
    })
    transport.onClose(() => {
      if (!this.#sessions.delete(session)) return
      session.closed = true
      this.#clock.clearTimeout(session.helloTimer)
      // After the frames of the session that are still in work, so a join that waits for a
      // hook cannot add the closed session to a room after the leave.
      session.queue = session.queue
        .then(async () => {
          const rooms = [...session.rooms]
          for (const room of rooms) this.#leave(session, room)
          await this.#options.onSessionEnd?.({ id: session.id, user: session.user, rooms })
        })
        .catch(error => this.#options.onError?.(error))
    })
  }

  /** Takes one frame from the rate limit of the session. False when it has none. */
  #take(session: Session<U>): boolean {
    const max = this.limits.maxMessagesPerSecond
    const now = this.#clock.now()
    session.tokens = Math.min(max, session.tokens + ((now - session.counted) / 1000) * max)
    session.counted = now
    if (session.tokens < 1) return false
    session.tokens--
    return true
  }

  /**
   * The user of a token, with the host `authenticate` hook. Null without the hook, for a token
   * that is not valid, or when the hook throws.
   */
  async authenticate(token: string | undefined): Promise<U | null> {
    const blank = token === undefined || token.trim() === ''
    if (blank && !this.#options.allowAnonymous) return null
    try {
      return (await this.#options.authenticate?.(blank ? undefined : token)) ?? null
    } catch (error) {
      this.#options.onError?.(error)
      return null
    }
  }

  /** Sends a document to the store feed of a room. Gives the cursor after it. */
  publish(room: string, document: JsonApiDocument): string {
    if (!isUserRoom(room) && hasNotification(document))
      throw new Error('dovetail: a notification goes only to a per-user room')
    return this.#feed(room, [{ op: 'upsert', document }])
  }

  /**
   * Stores a doc update that the server made, and relays it to each member of the room and to
   * the other servers. Its origin is `server`. It does not call `validateUpdate`: the update
   * comes from trusted server code. A `TooLargeError` of the persistence goes to the caller.
   */
  async writeDoc(room: string, doc: string, update: Uint8Array): Promise<void> {
    const encoded = toBase64(update)
    await this.#docs.append(room, doc, encoded)
    this.#relay(room, { type: 'doc-update', room, doc, update: encoded, origin: SERVER_ORIGIN })
    this.#toBus({
      type: 'doc-update',
      server: this.id,
      room,
      doc,
      update: encoded,
      origin: SERVER_ORIGIN,
    })
  }

  /**
   * Changes a document on the server: loads its stored updates into a new document of `engine`,
   * runs `change` on it, and gives the update to `writeDoc`. False when `change` changed
   * nothing. A client update that comes during the change merges, because the update is a CRDT
   * change.
   */
  async changeDoc<H extends ServerDocHandle>(
    room: string,
    doc: string,
    engine: { create(): H },
    change: (handle: H) => void | Promise<void>,
  ): Promise<boolean> {
    const handle = engine.create()
    try {
      for (const update of await this.#docs.load(room, doc)) handle.applyUpdate(fromBase64(update))
      const before = handle.encodeStateVector()
      let changed = false
      const stop = handle.onUpdate(() => (changed = true))
      try {
        await change(handle)
      } finally {
        stop()
      }
      if (!changed) return false
      await this.writeDoc(room, doc, handle.encodeUpdate(before))
      return true
    } finally {
      handle.destroy()
    }
  }

  /**
   * Adds a room guard: the rule of a module for its own rooms. The first guard that gives
   * `true` or `false` decides, after the rule of the per-user rooms and before the host
   * `authorize` hook. Thus a module keeps its rooms private with no code of the host. It gives
   * the function that removes the guard.
   */
  guard(rule: RoomGuard<U>): () => void {
    this.#guards.add(rule)
    return () => void this.#guards.delete(rule)
  }

  /**
   * Adds a snapshot provider. A member that joins a room with no `since`, or that gets `reset`,
   * gets the documents of each provider in a feed after the ack. Thus a client that loads the
   * page later sees the state that the room has now. It gives the function that removes the
   * provider.
   */
  snapshot(provider: SnapshotProvider<U>): () => void {
    this.#snapshots.add(provider)
    return () => void this.#snapshots.delete(provider)
  }

  /** Sends the delete of one record to the store feed of a room. Gives the cursor after it. */
  remove(room: string, ref: ResourceIdentifier): string {
    return this.#feed(room, [{ op: 'delete', ref }])
  }

  /** Makes a notification for a user, stores it and sends it to the per-user room (ADR 0009). */
  async notify(userId: string, payload: NotifyPayload): Promise<NotificationResource> {
    const notification: NotificationResource = {
      type: NOTIFICATION_TYPE,
      id: payload.id ?? crypto.randomUUID(),
      attributes: {
        ...payload.attributes,
        verb: payload.verb,
        createdAt: this.#now(),
        readAt: null,
        seenAt: null,
        archivedAt: null,
      },
      relationships: { actor: { data: payload.actor }, target: { data: payload.target } },
    }
    this.#check(userRoom(userId), [{ op: 'upsert', document: { data: notification } }])
    await this.notifications.add(userId, notification)
    this.publish(userRoom(userId), { data: notification })
    return notification
  }

  /** Marks one notification as read. Null when the user has no such notification. */
  markRead(userId: string, id: string): Promise<NotificationResource | null> {
    return this.#change(userId, id, { readAt: this.#now() })
  }

  /** Archives one notification. Null when the user has no such notification. */
  archive(userId: string, id: string): Promise<NotificationResource | null> {
    return this.#change(userId, id, { archivedAt: this.#now() })
  }

  /** Marks each unread notification of the user as read. Gives the count that changed. */
  async markAllRead(userId: string): Promise<number> {
    const changed = await this.notifications.markAllRead(userId, this.#now())
    const ops: StoreOp[] = changed.map(n => ({ op: 'upsert', document: { data: n } }))
    for (let i = 0; i < ops.length; i += this.limits.maxOps)
      this.#feed(userRoom(userId), ops.slice(i, i + this.limits.maxOps))
    return changed.length
  }

  /**
   * Sends a frame of a `POST /sse` on the bus, to the server that has its stream (ADR 0028). False
   * when the server has no bus, or when the bus fails: the error goes to `onError`.
   */
  async sendFrame(frame: { connection: string; auth: string; text: string }): Promise<boolean> {
    const bus = this.#options.bus
    if (!bus) return false
    try {
      await bus.publish({ type: 'frame', server: this.id, ...frame })
      return true
    } catch (error) {
      this.#options.onError?.(error)
      return false
    }
  }

  /** Closes each connection, and stops the listener of the bus. */
  close(): void {
    this.#unsubscribe?.()
    for (const session of [...this.#sessions]) session.transport.close(1001, 'server closed')
  }

  /** Sends a change of a room to the other servers. An error goes to `onError`. */
  #toBus(message: BusMessage): void {
    const bus = this.#options.bus
    if (!bus) return
    try {
      void Promise.resolve(bus.publish(message)).catch(error => this.#options.onError?.(error))
    } catch (error) {
      this.#options.onError?.(error)
    }
  }

  /** Gives a change of another server to the members of the room on this server. */
  #fromBus(message: BusMessage): void {
    if (message.server === this.id) return
    try {
      switch (message.type) {
        case 'feed':
          // With no room here, no member and no log need the ops.
          if (this.#rooms.has(message.room)) this.#feed(message.room, message.ops, undefined, true)
          return
        case 'doc-update': {
          const { room, doc, update, origin } = message
          return this.#relay(room, { type: 'doc-update', room, doc, update, origin })
        }
        case 'awareness':
          return this.#remoteAwareness(message.room, message.clientId, message.state)
        case 'frame':
          // The SSE routes take the frames (ADR 0028).
          return
        case 'signal':
          return this.#signalFromBus(message)
        default:
          throw new Error('dovetail: the bus gave a message of an unknown type')
      }
    } catch (error) {
      this.#options.onError?.(error)
    }
  }

  /**
   * Relays the awareness state of a client of another server. The state goes after
   * `awarenessTimeout` with no update, as a local state does, so a server that stops with no
   * removal does not leave its states.
   */
  #remoteAwareness(name: string, clientId: string, state: JsonObject | null): void {
    const room = this.#rooms.get(name)
    if (!room) return
    this.#clock.clearTimeout(room.remote.get(clientId))
    room.remote.delete(clientId)
    if (state !== null) {
      const timer = this.#clock.setTimeout(
        () => this.#remoteAwareness(name, clientId, null),
        this.#options.awarenessTimeout ?? 30_000,
      )
      room.remote.set(clientId, timer)
    }
    this.#relay(name, { type: 'awareness', room: name, clientId, state })
  }

  async #change(userId: string, id: string, changes: NotificationChanges) {
    const changed = await this.notifications.update(userId, id, changes)
    if (changed) this.publish(userRoom(userId), { data: changed })
    return changed
  }

  #now(): string {
    return new Date(this.#clock.now()).toISOString()
  }

  #room(name: string): Room<U> {
    let room = this.#rooms.get(name)
    if (!room) this.#rooms.set(name, (room = new Room<U>(this.#options.bus ? `.${this.id}` : '')))
    return room
  }

  /** Throws when the ops do not make a valid feed message, so a client never gets one. */
  #check(room: string, ops: StoreOp[]): void {
    const result = parseMessage({ type: 'feed', room, cursor: 'c0', ops }, { from: 'server' })
    if (!result.ok) throw new Error(`dovetail: ${result.error.message}`)
  }

  /**
   * Adds ops to the feed of a room and sends them to its members, but not to `except`. Ops of
   * this server also go to the bus.
   */
  #feed(name: string, ops: StoreOp[], except?: Session<U>, fromBus = false): string {
    this.#check(name, ops)
    const room = this.#room(name)
    if (room.seq === 0) {
      // The cursors of a new room start at the clock (in microseconds), so they are above the
      // cursors of an earlier room of the same name, also in an earlier process (R11).
      room.seq =
        room.base =
        room.floor =
          Math.max(Math.floor(this.#clock.now() * 1000), this.#highest)
    }
    for (const op of ops) {
      const bytes = JSON.stringify(op).length
      room.log.push({ seq: ++room.seq, op, bytes })
      room.bytes += bytes
    }
    this.#highest = Math.max(this.#highest, room.seq)
    // shortcut: each room keeps its log in memory; use a shared store to scale out.
    const { feedHistory, feedHistoryBytes } = this.limits
    while (
      room.log.length > feedHistory ||
      (room.log.length > 0 && room.bytes > feedHistoryBytes)
    ) {
      const dropped = room.log.shift()
      room.floor = dropped?.seq ?? room.floor
      room.bytes -= dropped?.bytes ?? 0
    }
    this.#idle(name, room)
    const message: ServerMessage = { type: 'feed', room: name, cursor: room.cursor, ops }
    for (const member of room.members) if (member !== except) member.send(message)
    if (!fromBus) this.#toBus({ type: 'feed', server: this.id, room: name, ops })
    return room.cursor
  }

  /** Forgets a room with no members: at once with no log, else after `roomIdleMs`. */
  #idle(name: string, room: Room<U>): void {
    this.#clock.clearTimeout(room.idle)
    room.idle = undefined
    if (room.members.size > 0) return
    const forget = () => {
      if (room.members.size > 0 || this.#rooms.get(name) !== room) return
      this.#rooms.delete(name)
      for (const timer of room.remote.values()) this.#clock.clearTimeout(timer)
    }
    if (room.log.length === 0) forget()
    else room.idle = this.#clock.setTimeout(forget, this.limits.roomIdleMs)
  }

  #relay(name: string, message: ServerMessage, except?: Session<U>): void {
    for (const member of this.#rooms.get(name)?.members ?? [])
      if (member !== except) member.send(message)
  }

  /**
   * True when `user` can do `action` in `room`: the rule of the per-user rooms, then the room
   * guards of the modules, then the host `authorize` hook. A module with an HTTP endpoint uses it.
   */
  allows(user: U | null, room: string, action: RoomAction): Promise<boolean> {
    return this.#allowed(user, room, action)
  }

  async #allowed(user: U | null, room: string, action: RoomAction): Promise<boolean> {
    if (isUserRoom(room) && (user === null || room !== userRoom(user.id))) return false
    for (const rule of [...this.#guards]) {
      const decided = await rule(user, room, action)
      if (decided !== undefined) return decided === true
    }
    if (!this.#options.authorize) return true
    return (await this.#options.authorize(user, room, action)) === true
  }

  #joined(session: Session<U>, room: string): void {
    if (!session.rooms.has(room)) throw new Refusal('not-joined', 'Join the room first.')
  }

  /** A write, a doc update and a step 2 change the room, so each one needs the write right. */
  async #writable(session: Session<U>, room: string): Promise<void> {
    this.#joined(session, room)
    if (!(await this.#allowed(session.user, room, 'write')))
      throw new Refusal('forbidden', 'You cannot write to this room.')
  }

  #fail(session: Session<U>, message: ClientMessage, error: unknown): void {
    if (error instanceof Refusal) {
      session.send({ type: 'error', ...refId(message), code: error.code, message: error.message })
      return
    }
    this.#options.onError?.(error)
    session.send({ type: 'error', ...refId(message), code: 'internal', message: 'Internal error.' })
  }

  async #handle(session: Session<U>, message: ClientMessage): Promise<void> {
    if (message.type === 'hello') return this.#hello(session, message.versions, message.token)
    if (session.version === undefined) throw new Refusal('invalid-message', 'Send hello first.')
    switch (message.type) {
      case 'ping':
        return session.send({ type: 'pong', ref: message.id })
      case 'join':
        return this.#join(session, message.id, message.room, message.since)
      case 'leave':
        this.#leave(session, message.room)
        return session.send({ type: 'ack', ref: message.id })
      case 'write':
        return this.#write(session, message)
      case 'doc-update':
        return this.#storeUpdate(session, message.room, message.doc, message.update)
      case 'doc-sync':
        if (message.step === 2)
          return this.#storeUpdate(session, message.room, message.doc, message.update)
        this.#joined(session, message.room)
        return this.#sync(session, message.room, message.doc)
      case 'signal':
        return this.#signal(session, message)
      case 'awareness': {
        this.#joined(session, message.room)
        if (message.state === null) return this.#awareness(session, message.room, null)
        const state = await this.#checkAwareness(session, message.room, message.state)
        if (session.closed || !session.rooms.has(message.room)) return
        return this.#awareness(session, message.room, state)
      }
    }
  }

  async #hello(session: Session<U>, versions: number[], token: string | undefined) {
    if (session.version !== undefined) throw new Refusal('invalid-message', 'Send hello once.')
    // Without the signals option, the server speaks version 1 only (ADR 0033).
    const spoken = this.#options.signals ? SUPPORTED_VERSIONS : [1]
    const version = negotiateVersion(versions, spoken)
    if (version === null) {
      session.send({
        type: 'error',
        code: 'unsupported-version',
        message: `This server speaks the versions ${spoken.join(', ')}.`,
      })
      return this.#closeLater(session, 1002, 'unsupported version')
    }
    if (this.#options.authenticate) {
      const user = await this.authenticate(token)
      if (!user) {
        session.send({ type: 'error', code: 'unauthorized', message: 'The token is not valid.' })
        return this.#closeLater(session, 1008, 'unauthorized')
      }
      session.user = user
    }
    const iceServers = version >= SIGNAL_VERSION ? await this.#iceServers(session.user) : []
    session.version = version
    this.#clock.clearTimeout(session.helloTimer)
    session.send({
      type: 'welcome',
      version,
      session: session.id,
      ...(session.user ? { user: { id: session.user.id } } : {}),
      ...(iceServers.length > 0 ? { iceServers } : {}),
    })
  }

  /** The ICE servers of the host hook. An exception goes to `onError`, and gives none. */
  async #iceServers(user: U | null): Promise<IceServer[]> {
    const hook = this.#options.iceServers
    if (!hook) return []
    try {
      return await hook(user)
    } catch (error) {
      this.#options.onError?.(error)
      return []
    }
  }

  /**
   * Relays a signal to its one target in the room (ADR 0033). The cheap checks come first, so a
   * flood does not call the host hook. A missing target is a silent drop: with more servers, a
   * server cannot know if the target exists, and a peer must not test which sessions exist.
   */
  async #signal(session: Session<U>, message: SignalMessage): Promise<void> {
    const { id, room, to, data } = message
    if ((session.version ?? 1) < SIGNAL_VERSION)
      throw new Refusal('invalid-message', 'A signal needs protocol version 2.')
    if (id === undefined || to === undefined)
      throw new Refusal('invalid-message', 'A signal needs an id and a target.')
    this.#joined(session, room)
    const bytes = new TextEncoder().encode(JSON.stringify(data)).length
    if (bytes > this.limits.maxSignalBytes)
      throw new Refusal(
        'too-large',
        `The data of a signal is larger than ${this.limits.maxSignalBytes} bytes.`,
      )
    if (!this.#takeSignal(session)) throw new Refusal('rate-limited', 'Slow down.')
    const allow = this.#options.signals
    const allowed =
      typeof allow === 'function' ? (await allow(session.user, room)) === true : allow === true
    if (!allowed) throw new Refusal('forbidden', 'You cannot send signals in this room.')
    if (session.closed || !session.rooms.has(room)) return
    const user = session.user ? { user: { id: session.user.id } } : {}
    // A target that is not on this server can be on another server of the bus.
    if (!this.#rooms.get(room)?.bySession.has(to)) {
      this.#toBus({ type: 'signal', server: this.id, room, from: session.id, to, ...user, data })
      return
    }
    this.#deliverSignal(room, to, { type: 'signal', room, from: session.id, ...user, data })
  }

  /**
   * Gives a signal to its target when the target is a session of version 2 in the room.
   * Otherwise it drops the signal and tells no one.
   */
  #deliverSignal(room: string, to: string, message: SignalMessage): void {
    const target = this.#rooms.get(room)?.bySession.get(to)
    if (!target || target.closed || (target.version ?? 1) < SIGNAL_VERSION) return
    target.send(message)
  }

  /**
   * Gives a signal of another server to its target on this server. The server of the sender made
   * the checks. This server checks the frame, as for each message of the bus, and gives it only
   * when it has signals on.
   */
  #signalFromBus(message: Extract<BusMessage, { type: 'signal' }>): void {
    if (!this.#options.signals) return
    const { room, from, to, user, data } = message
    const frame: SignalMessage = { type: 'signal', room, from, ...(user ? { user } : {}), data }
    const result = parseMessage(frame, { from: 'server' })
    if (!result.ok) throw new Error(`dovetail: ${result.error.message}`)
    this.#deliverSignal(room, to, frame)
  }

  /** Takes one signal from the signal rate of the session. False when it has none. */
  #takeSignal(session: Session<U>): boolean {
    const { maxSignalsPerSecond: rate, signalBurst: burst } = this.limits
    const now = this.#clock.now()
    session.signalTokens = Math.min(
      burst,
      session.signalTokens + ((now - session.signalCounted) / 1000) * rate,
    )
    session.signalCounted = now
    if (session.signalTokens < 1) return false
    session.signalTokens--
    return true
  }

  /** Closes after the frames that wait, so the client gets the error before the close. */
  #closeLater(session: Session<U>, code: number, reason: string): void {
    this.#clock.setTimeout(() => session.transport.close(code, reason), 0)
  }

  async #join(session: Session<U>, id: string, name: string, since: string | undefined) {
    if (!session.rooms.has(name) && session.rooms.size >= this.limits.maxRooms)
      throw new Refusal('rate-limited', `A connection can join ${this.limits.maxRooms} rooms.`)
    if (!(await this.#allowed(session.user, name, 'join')))
      throw new Refusal('forbidden', 'You cannot join this room.')
    if (session.closed) return
    const room = this.#room(name)
    this.#clock.clearTimeout(room.idle)
    room.members.add(session)
    room.bySession.set(session.id, session)
    session.rooms.add(name)
    const reset = since !== undefined && !room.canReplay(since)
    const cursor = room.cursor
    session.send({ type: 'ack', ref: id, cursor, ...(reset ? { reset } : {}) })
    if (since === undefined || reset) return this.#sendSnapshot(session, name, cursor)
    const after = room.seqOf(since) ?? room.seq
    const entries = room.log.filter(entry => entry.seq > after)
    for (let i = 0; i < entries.length; i += this.limits.maxOps) {
      const chunk = entries.slice(i, i + this.limits.maxOps)
      session.send({
        type: 'feed',
        room: name,
        cursor: room.cursorAt(chunk.at(-1)?.seq ?? room.seq),
        ops: chunk.map(entry => entry.op),
      })
    }
  }

  /** The state of the room now, for a member that has no cursor to replay from. */
  async #sendSnapshot(session: Session<U>, name: string, cursor: string): Promise<void> {
    if (this.#snapshots.size === 0) return
    const ops: StoreOp[] = []
    // A second join of the same room during the read uses the queue of the first one.
    const mine = !session.held.has(name)
    if (mine) session.held.set(name, [])
    for (const provider of [...this.#snapshots]) {
      try {
        for (const document of (await provider(name, session.user)) ?? [])
          ops.push({ op: 'upsert', document })
      } catch (error) {
        this.#options.onError?.(error)
      }
    }
    const waiting = mine ? (session.held.get(name) ?? []) : []
    if (mine) session.held.delete(name)
    if (session.closed || !session.rooms.has(name)) return
    for (let i = 0; i < ops.length; i += this.limits.maxOps)
      session.sendNow({
        type: 'feed',
        room: name,
        cursor,
        ops: ops.slice(i, i + this.limits.maxOps),
      })
    for (const message of waiting) session.sendNow(message)
  }

  #leave(session: Session<U>, name: string): void {
    this.#clearAwareness(session, name)
    const room = this.#rooms.get(name)
    room?.members.delete(session)
    room?.bySession.delete(session.id)
    session.rooms.delete(name)
    if (room) this.#idle(name, room)
  }

  async #write(session: Session<U>, message: WriteMessage) {
    const { id, room, op } = message
    await this.#writable(session, room)
    if (isUserRoom(room)) return this.#notificationWrite(session, message)
    if (op.op === 'upsert' && hasNotification(op.document)) {
      return session.send({
        type: 'reject',
        ref: id,
        status: 403,
        errors: [{ status: '403', title: 'A notification goes only to a per-user room.' }],
      })
    }
    const result = (await this.#options.handleWrite?.({
      user: session.user,
      session: session.id,
      id,
      room,
      op,
    })) ?? { ok: true }
    if (!result.ok) {
      return session.send({ type: 'reject', ref: id, status: result.status, errors: result.errors })
    }
    const fed: StoreOp = result.document ? { op: 'upsert', document: result.document } : op
    const cursor = this.#feed(room, [fed], session)
    session.send({
      type: 'ack',
      ref: id,
      cursor,
      ...(result.document ? { document: result.document } : {}),
    })
  }

  /** A write to the own per-user room changes the read, seen and archived times only. */
  async #notificationWrite(session: Session<U>, { id, room, op }: WriteMessage) {
    const data = op.op === 'upsert' ? op.document.data : null
    if (!data || Array.isArray(data) || data.type !== NOTIFICATION_TYPE || !session.user) {
      return session.send({
        type: 'reject',
        ref: id,
        status: 422,
        errors: [{ status: '422', title: 'A per-user room takes only notification upserts.' }],
      })
    }
    // A time goes from null to a value only once. So a queued write with old values does not
    // undo a newer change (for example, a mark read with `archivedAt: null` after an archive).
    const stored = await this.notifications.get(session.user.id, data.id)
    const changes: NotificationChanges = {}
    for (const key of ['readAt', 'seenAt', 'archivedAt'] as const) {
      const value = data.attributes?.[key]
      if (typeof value === 'string' && !stored?.attributes[key]) changes[key] = value
    }
    const changed = stored && (await this.notifications.update(session.user.id, data.id, changes))
    if (!changed) {
      return session.send({
        type: 'reject',
        ref: id,
        status: 404,
        errors: [{ status: '404', title: 'Not found' }],
      })
    }
    const document = { data: changed }
    const cursor = this.#feed(room, [{ op: 'upsert', document }], session)
    session.send({ type: 'ack', ref: id, cursor, document })
  }

  async #storeUpdate(session: Session<U>, room: string, doc: string, update: string) {
    await this.#writable(session, room)
    const validate = this.#options.validateUpdate
    if (validate) {
      const context = { user: session.user, session: session.id, room, doc }
      const valid = await Promise.resolve()
        .then(() => validate(fromBase64(update), context))
        .catch(error => void this.#options.onError?.(error))
      if (valid !== true) throw new Refusal('invalid-message', 'The update is not valid.')
    }
    try {
      await this.#docs.append(room, doc, update)
    } catch (error) {
      if (error instanceof TooLargeError) throw new Refusal('too-large', error.message)
      throw error
    }
    this.#relay(room, { type: 'doc-update', room, doc, update, origin: session.id }, session)
    this.#toBus({ type: 'doc-update', server: this.id, room, doc, update, origin: session.id })
  }

  async #sync(session: Session<U>, room: string, doc: string) {
    let updates = await this.#docs.load(room, doc)
    if (updates.length === 0) updates = ['']
    else if (updates.length > 1 && this.#options.mergeUpdates) {
      try {
        updates = [toBase64(this.#options.mergeUpdates(updates.map(fromBase64)))]
      } catch (error) {
        // One bad stored update must not make the doc unloadable: send them one by one.
        this.#options.onError?.(error)
      }
    }
    for (const update of updates) session.send({ type: 'doc-sync', room, doc, step: 2, update })
  }

  /** The state to relay: the one of `authorizeAwareness`, or the state with the user id. */
  async #checkAwareness(session: Session<U>, room: string, state: JsonObject): Promise<JsonObject> {
    const hook = this.#options.authorizeAwareness
    if (hook) {
      const checked = await hook(session.user, room, state)
      if (checked === false) throw new Refusal('forbidden', 'You cannot send this awareness state.')
      return checked
    }
    const user = state['user']
    if (!session.user || typeof user !== 'object' || user === null || Array.isArray(user))
      return state
    // The name and the other fields are client data. Only the id comes from the server.
    return { ...state, user: { ...user, id: session.user.id } }
  }

  #awareness(session: Session<U>, name: string, state: JsonObject | null): void {
    if (state === null) return this.#clearAwareness(session, name)
    const room = this.#room(name)
    const old = room.awareness.get(session)
    if (old) this.#clock.clearTimeout(old.timer)
    const timer = this.#clock.setTimeout(
      () => this.#clearAwareness(session, name),
      this.#options.awarenessTimeout ?? 30_000,
    )
    room.awareness.set(session, { state, timer })
    this.#relay(name, { type: 'awareness', room: name, clientId: session.id, state }, session)
    this.#toBus({ type: 'awareness', server: this.id, room: name, clientId: session.id, state })
  }

  #clearAwareness(session: Session<U>, name: string): void {
    const room = this.#rooms.get(name)
    const entry = room?.awareness.get(session)
    if (!room || !entry) return
    this.#clock.clearTimeout(entry.timer)
    room.awareness.delete(session)
    this.#relay(name, { type: 'awareness', room: name, clientId: session.id, state: null }, session)
    this.#toBus({
      type: 'awareness',
      server: this.id,
      room: name,
      clientId: session.id,
      state: null,
    })
  }
}

/** Makes a Dovetail server. Give each connection to `accept`, or use `dovetailRoutes`. */
export function createDovetailServer<U extends User = User>(
  options: DovetailServerOptions<U> = {},
): DovetailServer<U> {
  return new DovetailServer(options)
}
