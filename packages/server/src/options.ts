// The options of the server: the hooks of the host, the stores and the limits.
import { DEFAULT_LIMITS } from '@dovetail-ts/protocol'
import type {
  IceServer,
  JsonApiDocument,
  JsonApiError,
  JsonObject,
  Limits,
  ResourceIdentifier,
  StoreOp,
} from '@dovetail-ts/protocol'
import type { ServerBus } from './bus'
import type { DocPersistence, NotificationStore } from './stores'

/** A user, as the host `authenticate` hook gives it. */
export interface User {
  id: string
}

/** The actions that the host `authorize` hook decides (ADR 0007). */
export type RoomAction = 'join' | 'write'

/** The sessions that `reauthorize` checks: in a room, of a user (its id), or of a user in a room. */
export type AccessTarget = { room: string; user?: string } | { room?: string; user: string }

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
   * the server warns at the start when it has `authenticate`. The join right stays until the
   * session leaves the room: call `reauthorize` when you take it away (ADR 0045).
   */
  authorize?(user: U | null, room: string, action: RoomAction): boolean | Promise<boolean>
  /**
   * Checks an awareness state before the relay: gives the state to relay (the same or a new one),
   * or false to refuse it with `forbidden`. Only an object allows. Without it, the server sets `state.user.id` to the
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

/** A session that ended: its id (as in the `welcome`), its user and the rooms it had joined. */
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

export const DEFAULT_SERVER_LIMITS: ServerLimits = {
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
}

/** The real clock of the process. */
export const SYSTEM_CLOCK: ServerClock = {
  now: () => Date.now(),
  setTimeout: (run, ms) => {
    const timer = setTimeout(run, ms)
    // A server timer must not keep a Node process alive. A browser timer has no unref.
    ;(timer as { unref?: () => void }).unref?.()
    return timer
  },
  clearTimeout: id => clearTimeout(id as ReturnType<typeof setTimeout>),
}
