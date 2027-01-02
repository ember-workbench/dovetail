// The connection to a Dovetail server. Its life cycle is a Switchyard statechart (plan M1):
// Idle, Connecting, Open, Reconnecting (backoff with jitter), Offline and Closed.
import { Machine, State, invoke, not, onEntry, transition } from '@switchyard-ts/core'
import {
  SIGNAL_VERSION,
  SUPPORTED_VERSIONS,
  negotiateVersion,
  userRoom,
} from '@dovetail-ts/protocol'
import type {
  AckMessage,
  ClientMessage,
  ClientTransport,
  ErrorCode,
  ErrorMessage,
  FeedMessage,
  IceServer,
  JsonObject,
  PongMessage,
  RejectMessage,
  ServerMessage,
  StoreOp,
} from '@dovetail-ts/protocol'
import { backoffDelay } from './backoff'
import type { BackoffOptions, Timers } from './backoff'
import { browserNetwork } from './network'
import type { NetworkSignal } from './network'

/** The states of a connection. */
export class ConnectionState extends State {
  declare private readonly brand: never
  static Idle = ConnectionState.of('idle')
  static Connecting = ConnectionState.of('connecting')
  static Open = ConnectionState.of('open')
  static Reconnecting = ConnectionState.of('reconnecting')
  static Offline = ConnectionState.of('offline')
  static Closed = ConnectionState.of('closed')
}

const S = ConnectionState

/** The connection cannot send now, or it closed before the answer. The caller can retry. */
export class NetworkError extends Error {
  override name = 'NetworkError'
  constructor(
    message: string,
    /** The protocol error code, when the server sent one. */
    readonly code?: ErrorCode,
  ) {
    super(message)
  }
}

/** The server refused a request with a protocol error. */
export class ProtocolError extends Error {
  override name = 'ProtocolError'
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message)
  }
}

/** The answer to a write: an ack, or a reject with a 4xx status. */
export type WriteResult =
  { status: 'ack'; ack: AckMessage } | { status: 'reject'; reject: RejectMessage }

export interface ConnectionOptions {
  /**
   * Makes a new transport for each attempt. A transport cannot open again after it closes, so
   * the connection takes a factory: `() => new WebSocketTransport(url)`.
   */
  transport: () => ClientTransport
  /** The host auth hook (ADR 0007). The connection calls it before each attempt. */
  getToken?: () => string | undefined | Promise<string | undefined>
  /** The online state of the device. The default is the browser `online` and `offline` events. */
  network?: NetworkSignal
  /** The timers of the backoff. The default is the global scope. */
  clock?: Timers
  /** The source of the jitter. The default is `Math.random`. */
  random?: () => number
  backoff?: BackoffOptions
  /** Joins the per-user room (`user:<id>`) of the user of the welcome, for notifications. */
  joinUserRoom?: boolean
  /** The name and the version of the client, for the hello. */
  client?: { name: string; version: string }
  /**
   * The time in ms to wait for the answer to a request (a write, a join, a leave or a ping).
   * After it, the request fails with a NetworkError, which the caller can retry. A hello with no
   * welcome in this time moves the connection to Reconnecting. Default 15 000.
   */
  ackTimeout?: number
  /**
   * The time in ms between two pings while the connection is open. A ping with no pong in
   * `ackTimeout` moves the connection to Reconnecting. 0 sends no ping. Default 30 000.
   */
  heartbeatInterval?: number
  /**
   * Gets each error that a listener throws. The other listeners still get the message, and the
   * connection stays open. The default is `console.error`.
   */
  onError?: (error: unknown) => void
}

/** The statechart of the connection. The connection does the work in its hooks. */
export class ConnectionMachine extends Machine<ConnectionState> {
  /** The number of failed attempts since the last open. */
  attempt = 0

  constructor(readonly host: ConnectionHost) {
    super()
  }

  get isOnline(): boolean {
    return this.host.isOnline
  }

  @transition({ from: [S.Idle, S.Closed], to: S.Connecting, guard: 'isOnline' })
  @transition({ from: [S.Idle, S.Closed], to: S.Offline, guard: not('isOnline') })
  connect() {}

  @transition({ from: S.Connecting, to: S.Open })
  opened() {
    this.attempt = 0
  }

  @transition({ from: [S.Connecting, S.Open], to: S.Reconnecting, guard: 'isOnline' })
  @transition({ from: [S.Connecting, S.Open], to: S.Offline, guard: not('isOnline') })
  dropped() {}

  /** A fatal error, as no common protocol version. The connection does not retry. */
  @transition({ from: S.Connecting, to: S.Closed })
  failed() {}

  @transition({ from: S.Reconnecting, to: S.Connecting })
  retry() {
    this.attempt++
  }

  @transition({ from: [S.Connecting, S.Open, S.Reconnecting], to: S.Offline })
  offline() {}

  @transition({ from: S.Offline, to: S.Connecting })
  online() {}

  @transition({ to: S.Closed })
  close() {}

  @invoke(S.Connecting)
  handshake(signal: AbortSignal): Promise<void> {
    return this.host.handshake(signal)
  }

  @invoke(S.Reconnecting)
  wait(): () => void {
    return this.host.schedule(() => this.retry(), this.attempt)
  }

  @onEntry(S.Open)
  enterOpen() {
    this.host.enterOpen()
  }

  @onEntry(S.Reconnecting)
  enterReconnecting() {
    this.host.teardown()
  }

  @onEntry(S.Offline)
  enterOffline() {
    this.host.teardown()
  }

  @onEntry(S.Closed)
  enterClosed() {
    this.host.teardown()
  }
}

/** What the statechart asks of the connection. */
export interface ConnectionHost {
  readonly isOnline: boolean
  handshake(signal: AbortSignal): Promise<void>
  /** Runs `retry` after the backoff delay of `attempt`. Returns a function that cancels it. */
  schedule(retry: () => void, attempt: number): () => void
  enterOpen(): void
  teardown(): void
}

class Fatal extends Error {
  constructor(readonly error: { code: ErrorCode; message: string }) {
    super(error.message)
  }
}

type Answer = AckMessage | RejectMessage | PongMessage

interface Pending {
  resolve(message: Answer): void
  reject(error: Error): void
  timer: unknown
}

/** The wait of one handshake for its welcome. */
interface WelcomeWait {
  resolve(): void
  reject(error: Error): void
}

interface RoomEntry {
  cursor: string | undefined
  joined: boolean
  /** The join request in flight, or undefined. */
  joining: Promise<unknown> | undefined
  waiters: { resolve(): void; reject(error: Error): void }[]
  /** The failed joins of a held room since its last ack, for the backoff of the next join. */
  failures: number
  /** The refusal of the server since the last join ack, or undefined. */
  refusal: ProtocolError | undefined
  /** Cancels the timer of the next join of a held room, or undefined. */
  cancelRetry: (() => void) | undefined
}

type Listener<T extends ServerMessage['type']> = (
  message: Extract<ServerMessage, { type: T }>,
) => void

/** The error codes that the client cannot fix by a retry. They become a reject. */
const REJECT_STATUS: Partial<Record<ErrorCode, number>> = {
  'invalid-message': 400,
  forbidden: 403,
  'too-large': 413,
}

/**
 * A connection to a Dovetail server over any transport. It sends the hello with the token of
 * the host, negotiates the version, joins rooms again after each reconnect, and gives each
 * message to its subscribers.
 */
export class Connection implements ConnectionHost {
  readonly machine: ConnectionMachine
  /** The session id of the last welcome. */
  session: string | undefined
  /** The protocol version of the last welcome. */
  version: number | undefined
  /** The user of the last welcome. */
  user: { id: string } | undefined
  /** The last protocol error from the server. */
  error: { code: ErrorCode; message: string } | undefined
  /** The ICE servers of the last welcome (protocol version 2), or undefined. */
  iceServers: IceServer[] | undefined

  readonly #options: ConnectionOptions
  readonly #network: NetworkSignal
  readonly #clock: Timers
  #transport: ClientTransport | undefined
  #welcome: WelcomeWait | undefined
  #pending = new Map<string, Pending>()
  #rooms = new Map<string, RoomEntry>()
  #listeners = new Map<string, Set<(message: ServerMessage) => void>>()
  #feeds = new Map<string, Set<(message: FeedMessage) => void>>()
  #joins = new Map<string, Set<() => void>>()
  #resets = new Map<string, Set<() => void>>()
  #refusals = new Map<string, Set<(error: ProtocolError) => void>>()
  #holds = new Map<string, number>()
  #holderListeners = new Set<(room: string) => void>()
  #states = new Set<(state: ConnectionState) => void>()
  #nextId = 1
  #heartbeat: unknown
  /** The ids of the recent signals. A refusal of one of them does not change `error`. */
  #signals = new Set<string>()

  constructor(options: ConnectionOptions) {
    this.#options = options
    this.#network = options.network ?? browserNetwork()
    this.#clock = options.clock ?? globalThis
    this.machine = new ConnectionMachine(this)
    let last = this.machine.state
    this.machine.subscribe(machine => {
      if (machine.state === last) return
      last = machine.state
      for (const listener of [...this.#states]) this.#call(listener, last)
    })
    this.#network.subscribe(() => this.#networkChanged())
  }

  /** The current state. */
  get state(): ConnectionState {
    return this.machine.state
  }

  /** The number of failed attempts since the last open. */
  get attempt(): number {
    return this.machine.attempt
  }

  get isOnline(): boolean {
    return this.#network.isOnline
  }

  /** True when the connection can send. */
  get isOpen(): boolean {
    return this.machine.matches(S.Open)
  }

  /** The rooms that the connection joins, also after a reconnect. */
  get rooms(): string[] {
    return [...this.#rooms.keys()]
  }

  /** The last feed cursor of `room`. */
  cursor(room: string): string | undefined {
    return this.#rooms.get(room)?.cursor
  }

  /** Starts the connection. It opens when the network is online. */
  connect(): void {
    if (this.machine.can.connect) this.machine.connect()
  }

  /** Closes the connection. It does not reconnect until the next `connect()`. */
  close(): void {
    this.machine.close()
  }

  /** Calls `listener` on each change of the state. Returns a function that stops it. */
  onStateChange(listener: (state: ConnectionState) => void): () => void {
    this.#states.add(listener)
    return () => this.#states.delete(listener)
  }

  /** Calls `listener` for each message of the type `type`. Returns a function that stops it. */
  onMessage<T extends ServerMessage['type']>(type: T, listener: Listener<T>): () => void {
    const set = this.#listeners.get(type) ?? new Set()
    // The dispatch gives each listener only the messages of its type.
    const wrapped = listener as (message: ServerMessage) => void
    set.add(wrapped)
    this.#listeners.set(type, set)
    return () => set.delete(wrapped)
  }

  /** Calls `listener` for each store feed message of `room`. Returns a function that stops it. */
  onFeed(room: string, listener: (message: FeedMessage) => void): () => void {
    const set = this.#feeds.get(room) ?? new Set()
    set.add(listener)
    this.#feeds.set(room, set)
    return () => set.delete(listener)
  }

  /**
   * Joins `room`, now and after each reconnect, with the last feed cursor (or `since`). Resolves
   * when the server acks the join.
   */
  join(room: string, since?: string): Promise<void> {
    let entry = this.#rooms.get(room)
    if (!entry) {
      entry = {
        cursor: since,
        joined: false,
        joining: undefined,
        waiters: [],
        failures: 0,
        refusal: undefined,
        cancelRetry: undefined,
      }
      this.#rooms.set(room, entry)
    }
    if (entry.joined) return Promise.resolve()
    // A join that failed (forbidden, rate-limited or no answer) sends again at the next call.
    if (this.isOpen && !entry.joining) this.#sendJoin(room, entry)
    const waiting = entry
    return new Promise((resolve, reject) => waiting.waiters.push({ resolve, reject }))
  }

  /**
   * Holds `room`: joins it at the first hold, and leaves it when the last holder calls the
   * function that this returns. The sync client, doc sessions and presence rooms use it, so
   * one of them does not leave a room that another one still uses.
   */
  retain(room: string): () => void {
    const count = this.#holds.get(room) ?? 0
    this.#holds.set(room, count + 1)
    if (count === 0) this.join(room).catch(() => {})
    this.#holdersChanged(room)
    let released = false
    return () => {
      if (released) return
      released = true
      const left = (this.#holds.get(room) ?? 1) - 1
      if (left > 0) {
        this.#holds.set(room, left)
      } else {
        this.#holds.delete(room)
        this.leave(room).catch(() => {})
      }
      this.#holdersChanged(room)
    }
  }

  /** The number of holders of `room` (`retain` calls that are not released). */
  holders(room: string): number {
    return this.#holds.get(room) ?? 0
  }

  /**
   * Calls `listener` with the room after each change of its holders. A hold does not always
   * send a message, so this is the only signal of the change. Returns a function that stops it.
   */
  onHoldersChange(listener: (room: string) => void): () => void {
    this.#holderListeners.add(listener)
    return () => this.#holderListeners.delete(listener)
  }

  #holdersChanged(room: string): void {
    for (const listener of [...this.#holderListeners]) this.#call(listener, room)
  }

  /**
   * Calls `listener` after each join ack of `room`: the first join and each join after a
   * reconnect. When the room is joined now, it also calls it once, in a microtask. Returns a
   * function that stops it.
   */
  onJoin(room: string, listener: () => void): () => void {
    const set = this.#joins.get(room) ?? new Set()
    set.add(listener)
    this.#joins.set(room, set)
    if (this.isOpen && this.#rooms.get(room)?.joined) {
      queueMicrotask(() => {
        if (set.has(listener) && this.isOpen && this.#rooms.get(room)?.joined)
          this.#call(listener, undefined)
      })
    }
    return () => set.delete(listener)
  }

  /**
   * Calls `listener` after each join ack of `room` with `reset: true`, before the join
   * listeners. The server could not send each change after the cursor of the client
   * (ADR 0024), so the client must load the data of the room again. Returns a function that
   * stops it.
   */
  onReset(room: string, listener: () => void): () => void {
    const set = this.#resets.get(room) ?? new Set()
    set.add(listener)
    this.#resets.set(room, set)
    return () => set.delete(listener)
  }

  /**
   * Calls `listener` when the server refuses the join of `room`, and when it removes this client
   * from `room` later (ADR 0045). When the server refused the room before, it also calls it once,
   * in a microtask. The next join is at the next `join()` or reconnect. After a removal with
   * another code than `forbidden`, a held room joins again after the backoff. Returns a function
   * that stops it.
   */
  onRefusal(room: string, listener: (error: ProtocolError) => void): () => void {
    const set = this.#refusals.get(room) ?? new Set()
    set.add(listener)
    this.#refusals.set(room, set)
    if (this.#rooms.get(room)?.refusal) {
      queueMicrotask(() => {
        const refusal = this.#rooms.get(room)?.refusal
        if (set.has(listener) && refusal) this.#call(listener, refusal)
      })
    }
    return () => set.delete(listener)
  }

  /** Leaves `room`. Resolves when the server acks, or at once when the connection is not open. */
  async leave(room: string): Promise<void> {
    const entry = this.#rooms.get(room)
    if (!entry) return
    this.#rooms.delete(room)
    entry.cancelRetry?.()
    for (const waiter of entry.waiters) waiter.reject(new NetworkError(`left ${room}`))
    if (this.isOpen) await this.#request({ type: 'leave', id: this.#id(), room })
  }

  /** Sends a message. Throws a NetworkError when the connection is not open. */
  send(message: ClientMessage): void {
    if (!this.isOpen || !this.#transport) throw new NetworkError('the connection is not open')
    this.#transmit(this.#transport, message)
  }

  /** Sends on `transport`. A transport that closes now can throw: that is a NetworkError too. */
  #transmit(transport: ClientTransport, message: ClientMessage): void {
    try {
      transport.send(message)
    } catch (error) {
      throw new NetworkError(error instanceof Error ? error.message : String(error))
    }
  }

  /** True when the session can send and get signals (protocol version 2, ADR 0033). */
  get canSignal(): boolean {
    return this.isOpen && (this.version ?? 1) >= SIGNAL_VERSION
  }

  /**
   * Sends a signal to the session `to` in `room`, and gives its request id. The server relays it
   * to that one peer, and answers only a refusal: an `error` with the id as `ref`, which goes to
   * the `error` listeners. Throws a NetworkError when the connection is not open, and a
   * ProtocolError (`unsupported-version`) when the server does not speak version 2.
   */
  signal(room: string, to: string, data: JsonObject): string {
    if (!this.isOpen || !this.#transport) throw new NetworkError('the connection is not open')
    if (!this.canSignal)
      throw new ProtocolError('unsupported-version', 'calls are not available on this server')
    const id = `g${this.#nextId++}`
    this.#signals.add(id)
    // Keep the ids of the last 256 signals only. A refusal comes soon after its signal.
    if (this.#signals.size > 256) this.#signals.delete(this.#signals.values().next().value ?? '')
    this.#transmit(this.#transport, { type: 'signal', id, room, to, data })
    return id
  }

  /**
   * Sends a write with the id `id`. Resolves with the ack or the reject. Rejects with a
   * NetworkError when the connection is not open, closes before the answer, or the server
   * sends an error that a retry can fix.
   */
  async write(id: string, room: string, op: StoreOp): Promise<WriteResult> {
    const answer = await this.#request({ type: 'write', id, room, op })
    if (answer.type === 'ack') return { status: 'ack', ack: answer }
    if (answer.type === 'reject') return { status: 'reject', reject: answer }
    throw new NetworkError(`the server answered the write ${id} with a pong`)
  }

  /**
   * Sends a ping and resolves at the pong. The server handles the messages of a connection in
   * order, so at the pong it has each message that the client sent before the ping.
   */
  async ping(): Promise<void> {
    await this.#request({ type: 'ping', id: this.#id() })
  }

  // The hooks of the statechart.

  /** @internal */
  async handshake(signal: AbortSignal): Promise<void> {
    let own: WelcomeWait | undefined
    try {
      const token = await this.#options.getToken?.()
      if (signal.aborted) return
      const transport = this.#newTransport()
      const welcome = new Promise<void>((resolve, reject) => (own = { resolve, reject }))
      this.#welcome = own
      // A teardown can reject it before the await below. The await still sees the rejection.
      welcome.catch(() => {})
      await transport.open()
      if (signal.aborted) {
        // The teardown came while the transport opened, so it did not close it.
        transport.close(1000, 'closed by the client')
        return
      }
      await this.#hello(transport, token, welcome)
      if (!signal.aborted) this.machine.opened()
    } catch (error) {
      if (signal.aborted) return
      if (error instanceof Fatal) {
        this.error = error.error
        this.machine.failed()
      } else {
        this.machine.dropped()
      }
    } finally {
      // After a close and a connect, the next handshake can wait for its own welcome now.
      if (this.#welcome === own) this.#welcome = undefined
    }
  }

  #newTransport(): ClientTransport {
    const transport = this.#options.transport()
    this.#transport = transport
    transport.onMessage(message => {
      if (this.#transport === transport) this.#receive(message)
    })
    transport.onClose(() => {
      if (this.#transport !== transport) return
      this.#transport = undefined
      if (this.machine.can.dropped) this.machine.dropped()
    })
    return transport
  }

  /** Sends the hello, and waits for the welcome. */
  async #hello(
    transport: ClientTransport,
    token: string | undefined,
    welcome: Promise<void>,
  ): Promise<void> {
    transport.send({
      type: 'hello',
      versions: [...SUPPORTED_VERSIONS],
      ...(token === undefined ? {} : { token }),
      ...(this.#options.client ? { client: this.#options.client } : {}),
    })
    const own = this.#welcome
    const timer = this.#clock.setTimeout(
      () => own?.reject(new NetworkError('no welcome in time')),
      this.#options.ackTimeout ?? 15_000,
    )
    await welcome.finally(() => this.#clock.clearTimeout(timer))
  }

  /** @internal */
  schedule(retry: () => void, attempt: number): () => void {
    const delay = backoffDelay(attempt, this.#options.backoff, this.#options.random)
    const id = this.#clock.setTimeout(retry, delay)
    return () => this.#clock.clearTimeout(id)
  }

  /** @internal */
  enterOpen(): void {
    this.#beat()
    for (const [room, entry] of this.#rooms) this.#sendJoin(room, entry)
    const user = this.user
    if (this.#options.joinUserRoom && user) void this.join(userRoom(user.id)).catch(() => {})
  }

  /** @internal */
  teardown(): void {
    this.#clock.clearTimeout(this.#heartbeat)
    const transport = this.#transport
    this.#transport = undefined
    if (transport?.isOpen) transport.close(1000, 'closed by the client')
    this.#welcome?.reject(new NetworkError('the connection closed'))
    for (const pending of this.#pending.values()) {
      this.#clock.clearTimeout(pending.timer)
      pending.reject(new NetworkError('the connection closed before the answer'))
    }
    this.#pending.clear()
    for (const entry of this.#rooms.values()) {
      entry.joined = false
      entry.joining = undefined
      entry.cancelRetry?.()
      entry.cancelRetry = undefined
    }
  }

  /** Sends a ping after the heartbeat interval. A ping with no pong drops the connection. */
  #beat(): void {
    const interval = this.#options.heartbeatInterval ?? 30_000
    if (interval <= 0) return
    const transport = this.#transport
    this.#heartbeat = this.#clock.setTimeout(() => {
      this.ping().then(
        () => {
          if (this.#transport === transport) this.#beat()
        },
        () => {
          if (this.#transport === transport && this.machine.can.dropped) this.machine.dropped()
        },
      )
    }, interval)
  }

  #networkChanged(): void {
    if (this.#network.isOnline) {
      if (this.machine.matches(S.Offline)) this.machine.online()
    } else if (this.machine.can.offline) {
      this.machine.offline()
    }
  }

  #receive(message: ServerMessage): void {
    if (this.#welcome) this.#handshakeMessage(message)
    else if (message.type === 'error') this.#error(message)
    else if (message.type === 'feed') this.#feed(message)
    else if (message.type === 'ack' || message.type === 'reject' || message.type === 'pong')
      this.#settle(message.ref, pending => pending.resolve(message))
    this.#callAll(this.#listeners.get(message.type), message)
  }

  #feed(message: FeedMessage): void {
    const entry = this.#rooms.get(message.room)
    if (entry) entry.cursor = message.cursor
    this.#callAll(this.#feeds.get(message.room), message)
  }

  #callAll<T>(listeners: ReadonlySet<(value: T) => void> | undefined, value: T): void {
    for (const listener of [...(listeners ?? [])]) this.#call(listener, value)
  }

  /** Calls one listener. An error goes to `onError`, so the other listeners still run. */
  #call<T>(listener: (value: T) => void, value: T): void {
    try {
      listener(value)
    } catch (error) {
      ;(this.#options.onError ?? console.error)(error)
    }
  }

  #handshakeMessage(message: ServerMessage): void {
    const welcome = this.#welcome
    if (!welcome) return
    if (message.type === 'welcome') {
      if (negotiateVersion([message.version], SUPPORTED_VERSIONS) === null) {
        welcome.reject(
          new Fatal({
            code: 'unsupported-version',
            message: `the server chose version ${message.version}, which this client does not know`,
          }),
        )
        return
      }
      this.session = message.session
      this.version = message.version
      this.user = message.user
      this.iceServers = message.iceServers
      this.error = undefined
      welcome.resolve()
    } else if (message.type === 'error') {
      this.error = { code: message.code, message: message.message }
      // An unsupported version is fatal. Other errors (as `unauthorized`) retry with a new token.
      welcome.reject(
        message.code === 'unsupported-version'
          ? new Fatal(this.error)
          : new NetworkError(message.message, message.code),
      )
    }
  }

  #error(message: ErrorMessage): void {
    // A refused signal is an answer for the call core, not a state of the connection.
    if (message.ref !== undefined && this.#signals.delete(message.ref)) return
    this.error = { code: message.code, message: message.message }
    if (message.ref !== undefined && this.#pending.has(message.ref)) {
      const ref = message.ref
      const status = REJECT_STATUS[message.code]
      this.#settle(ref, pending =>
        status === undefined
          ? pending.reject(new NetworkError(message.message, message.code))
          : pending.resolve({
              type: 'reject',
              ref,
              status,
              errors: [{ status: String(status), code: message.code, detail: message.message }],
            }),
      )
    } else if (message.room !== undefined && message.doc === undefined) {
      this.#removed(message.room, new ProtocolError(message.code, message.message))
    } else if (message.code === 'unauthorized') {
      // The token expired: close, so the reconnect asks the host for a new token.
      this.#transport?.close(4001, 'unauthorized')
    }
  }

  /** The server removed this client from a room (ADR 0045). */
  #removed(room: string, error: ProtocolError): void {
    const entry = this.#rooms.get(room)
    if (!entry?.joined) return
    entry.joined = false
    this.#refuse(room, entry, error)
    if (error.code !== 'forbidden') this.#retryJoin(room, entry)
  }

  #refuse(room: string, entry: RoomEntry, error: ProtocolError): void {
    entry.refusal = error
    this.#callAll(this.#refusals.get(room), error)
  }

  #settle(ref: string, run: (pending: Pending) => void): void {
    const pending = this.#pending.get(ref)
    if (!pending) return
    this.#pending.delete(ref)
    this.#clock.clearTimeout(pending.timer)
    run(pending)
  }

  #sendJoin(room: string, entry: RoomEntry): void {
    const since = entry.cursor
    const joining = this.#request({
      type: 'join',
      id: this.#id(),
      room,
      ...(since === undefined ? {} : { since }),
    })
    entry.joining = joining
    // Only the answer to the newest join of the entry counts.
    const current = () => this.#rooms.get(room) === entry && entry.joining === joining
    joining.then(
      answer => {
        if (!current()) return
        entry.joining = undefined
        this.#joinAnswer(room, entry, since, answer)
      },
      (error: unknown) => {
        // A drop: the waiters wait, and the next open joins again.
        if (!current() || !this.isOpen) return
        // A server error or no answer in time: the next join() sends again.
        entry.joining = undefined
        const failure = error instanceof Error ? error : new NetworkError(String(error))
        for (const waiter of entry.waiters.splice(0)) waiter.reject(failure)
        this.#retryJoin(room, entry)
      },
    )
  }

  /** Handles the answer to the newest join of a room. */
  #joinAnswer(room: string, entry: RoomEntry, since: string | undefined, answer: Answer): void {
    if (answer.type === 'reject') {
      const error = new ProtocolError('forbidden', answer.errors[0]?.detail ?? 'join refused')
      for (const waiter of entry.waiters.splice(0)) waiter.reject(error)
      this.#refuse(room, entry, error)
      return
    }
    const reset = answer.type === 'ack' && answer.reset === true
    if (answer.type === 'ack') this.#joinCursor(entry, since, answer.cursor, reset)
    entry.joined = true
    entry.refusal = undefined
    entry.failures = 0
    if (reset) this.#callAll(this.#resets.get(room), undefined)
    for (const waiter of entry.waiters.splice(0)) waiter.resolve()
    this.#callAll(this.#joins.get(room), undefined)
  }

  /**
   * Joins a held room again after the backoff, when its join failed and the connection stays
   * open. Nothing else would join it before the next reconnect.
   */
  #retryJoin(room: string, entry: RoomEntry): void {
    if (this.holders(room) === 0) return
    const delay = backoffDelay(entry.failures++, this.#options.backoff, this.#options.random)
    const timer = this.#clock.setTimeout(() => {
      entry.cancelRetry = undefined
      // The drain loop or a reconnect can join the room first.
      if (this.#rooms.get(room) !== entry || !this.isOpen || entry.joined || entry.joining) return
      if (this.holders(room) > 0) this.#sendJoin(room, entry)
    }, delay)
    entry.cancelRetry = () => this.#clock.clearTimeout(timer)
  }

  /**
   * Sets the cursor of a room at the join ack. A join with `since` keeps that cursor: the
   * replay comes after the ack, and its feed messages move the cursor. When the socket drops
   * before the replay, the next join asks for the same ops again. A `reset` ack has no replay,
   * so its cursor is the cursor of the client after the reload of the room.
   */
  #joinCursor(
    entry: RoomEntry,
    since: string | undefined,
    cursor: string | undefined,
    reset: boolean,
  ): void {
    if ((since === undefined || reset) && cursor !== undefined) entry.cursor = cursor
  }

  #request(message: Extract<ClientMessage, { id: string }>): Promise<Answer> {
    if (!this.isOpen || !this.#transport) {
      return Promise.reject(new NetworkError('the connection is not open'))
    }
    const transport = this.#transport
    const id = message.id
    return new Promise((resolve, reject) => {
      const pending: Pending = { resolve, reject, timer: undefined }
      // The timer belongs to this send. A resend with the same id has its own timer.
      pending.timer = this.#clock.setTimeout(() => {
        if (this.#pending.get(id) !== pending) return
        this.#pending.delete(id)
        reject(new NetworkError(`no answer to ${message.type} ${id} in time`))
      }, this.#options.ackTimeout ?? 15_000)
      this.#pending.set(id, pending)
      try {
        this.#transmit(transport, message)
      } catch (error) {
        this.#settle(id, () => reject(error))
      }
    })
  }

  #id(): string {
    return `r${this.#nextId++}`
  }
}
