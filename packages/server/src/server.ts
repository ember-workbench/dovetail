// The core of the Node server: sessions, rooms, the store feed, the doc relay, awareness and
// notifications. It takes a ServerTransport for each connection, so the WebSocket endpoint,
// the SSE endpoint and the in-page FakeHub use the same logic (ADR 0012).
import {
  SIGNAL_VERSION,
  SUPPORTED_VERSIONS,
  fromBase64,
  isUserRoom,
  negotiateVersion,
  toBase64,
  userRoom,
} from '@dovetail-ts/protocol'
import type {
  ClientMessage,
  DocSyncMessage,
  DocUpdateMessage,
  IceServer,
  JoinMessage,
  JsonApiDocument,
  JsonObject,
  JsonValue,
  NotificationResource,
  ResourceIdentifier,
  ServerMessage,
  ServerTransport,
  SignalMessage,
  StoreOp,
  WriteMessage,
} from '@dovetail-ts/protocol'
import { AccessChecks } from './access'
import type { ServerBus } from './bus'
import { hasNotification, isNotification, newNotification, setTimes } from './notification-tools'
import { DEFAULT_SERVER_LIMITS, SYSTEM_CLOCK } from './options'
import type {
  AccessTarget,
  DovetailServerOptions,
  NotifyPayload,
  RoomAction,
  RoomGuard,
  ServerClock,
  ServerDocHandle,
  ServerLimits,
  SnapshotProvider,
  User,
  WriteResult,
} from './options'
import { RoomRules } from './room-rules'
import { Rooms } from './rooms'
import { Rate, Refusal, Session } from './session'
import { Snapshots } from './snapshots'
import { MemoryDocPersistence, MemoryNotificationStore, TooLargeError } from './stores'
import type { DocPersistence, NotificationChanges, NotificationStore } from './stores'

export type {
  AccessTarget,
  DovetailServerOptions,
  NotifyPayload,
  RoomAction,
  RoomGuard,
  ServerClock,
  ServerDocHandle,
  ServerLimits,
  SessionInfo,
  SnapshotProvider,
  UpdateContext,
  User,
  WriteContext,
  WriteResult,
} from './options'

/** The origin of the doc updates that the server makes (`writeDoc`, `changeDoc`). */
export const SERVER_ORIGIN = 'server'

/** What an error names: the request, or the document of a message that has no id. */
function subject(message: ClientMessage): { ref?: string; room?: string; doc?: string } {
  if (message.type === 'doc-update' || message.type === 'doc-sync')
    return { room: message.room, doc: message.doc }
  // An awareness message gets no `room`: that is the error of a removal from the room.
  return 'id' in message && message.id !== undefined ? { ref: message.id } : {}
}

const isObject = (value: JsonValue | undefined): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function warnOpen(warn: (message: string) => void = console.warn): void {
  warn('dovetail: the server has no authorize hook, so each user can join and write each room.')
}

const reject = (ref: string, status: number, title: string): ServerMessage => ({
  type: 'reject',
  ref,
  status,
  errors: [{ status: String(status), title }],
})

export class DovetailServer<U extends User = User> {
  readonly limits: ServerLimits
  readonly notifications: NotificationStore
  readonly #options: DovetailServerOptions<U>
  readonly #snapshots: Snapshots<U>
  readonly #rules: RoomRules<U>
  readonly #docs: DocPersistence
  readonly #clock: ServerClock
  readonly #rooms: Rooms<U>
  readonly #access: AccessChecks<U>
  readonly #sessions = new Set<Session<U>>()
  /** The id of this server on the bus. */
  readonly id = crypto.randomUUID().replaceAll('-', '').slice(0, 12)

  constructor(options: DovetailServerOptions<U> = {}) {
    this.#options = options
    this.limits = { ...DEFAULT_SERVER_LIMITS, ...options.limits }
    this.notifications = options.notifications ?? new MemoryNotificationStore()
    this.#docs = options.docs ?? new MemoryDocPersistence()
    this.#clock = options.clock ?? SYSTEM_CLOCK
    this.#rules = new RoomRules<U>(options)
    this.#snapshots = new Snapshots<U>(this.limits, error => this.#report(error))
    if (options.authenticate && !options.authorize) warnOpen(options.onWarning)
    this.#rooms = new Rooms<U>({
      id: this.id,
      limits: this.limits,
      clock: this.#clock,
      awarenessTimeout: options.awarenessTimeout ?? 30_000,
      signals: Boolean(options.signals),
      bus: options.bus,
      reauthorize: target => void this.#access.run(target),
      report: error => this.#report(error),
    })
    this.#access = new AccessChecks<U>(this.#sessions, this.#rooms, this.#rules, error =>
      this.#report(error),
    )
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
    const now = this.#clock.now()
    const { maxMessagesPerSecond, maxSignalsPerSecond, signalBurst } = this.limits
    const session = new Session<U>(
      `s-${crypto.randomUUID()}`,
      transport,
      new Rate(maxMessagesPerSecond, maxMessagesPerSecond, now),
      new Rate(maxSignalsPerSecond, signalBurst, now),
    )
    this.#sessions.add(session)
    const expire = () => {
      if (session.version === undefined) transport.close(1008, 'no hello')
    }
    session.helloTimer = this.#clock.setTimeout(() => {
      // The hello can be in work, as when `authenticate` is slow.
      if (session.pending === 0) expire()
      else session.queue = session.queue.then(expire)
    }, this.limits.helloTimeoutMs)
    transport.onMessage(message => {
      if (session.pending >= this.limits.maxQueue || !session.frames.take(this.#clock.now())) {
        // A doc update has no id, so the client cannot know that it was dropped: close, and the
        // reconnect syncs the doc again. Awareness goes again by itself, so the server drops it.
        if (message.type === 'doc-update' || message.type === 'doc-sync')
          return transport.close(1013, 'rate limited')
        session.send({
          type: 'error',
          ...subject(message),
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
          for (const room of rooms) this.#rooms.leave(session, room)
          await this.#options.onSessionEnd?.({ id: session.id, user: session.user, rooms })
        })
        .catch(error => this.#report(error))
    })
  }

  /** Gives an exception to `onError`. An exception of that hook must not stop the server. */
  #report(error: unknown): void {
    try {
      this.#options.onError?.(error)
    } catch {
      // The hook has no place for its own exception.
    }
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
      this.#report(error)
      return null
    }
  }

  /** Sends a document to the store feed of a room. Gives the cursor after it. */
  publish(room: string, document: JsonApiDocument): string {
    if (!isUserRoom(room) && hasNotification(document))
      throw new Error('dovetail: a notification goes only to a per-user room')
    return this.#rooms.feed(room, [{ op: 'upsert', document }])
  }

  /**
   * Stores a doc update that the server made, and relays it to each member of the room and to
   * the other servers. Its origin is `server`. It does not call `validateUpdate`: the update
   * comes from trusted server code. A `TooLargeError` of the persistence goes to the caller.
   */
  async writeDoc(room: string, doc: string, update: Uint8Array): Promise<void> {
    const encoded = toBase64(update)
    await this.#docs.append(room, doc, encoded)
    this.#rooms.relay(room, {
      type: 'doc-update',
      room,
      doc,
      update: encoded,
      origin: SERVER_ORIGIN,
    })
    this.#rooms.toBus({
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
    return this.#rules.add(rule)
  }

  /**
   * Adds a snapshot provider. A member that joins a room with no `since`, or that gets `reset`,
   * gets the documents of each provider in a feed after the ack. Thus a client that loads the
   * page later sees the state that the room has now. It gives the function that removes the
   * provider.
   */
  snapshot(provider: SnapshotProvider<U>): () => void {
    return this.#snapshots.add(provider)
  }

  /** Sends the delete of one record to the store feed of a room. Gives the cursor after it. */
  remove(room: string, ref: ResourceIdentifier): string {
    return this.#rooms.feed(room, [{ op: 'delete', ref }])
  }

  /** Makes a notification for a user, stores it and sends it to the per-user room (ADR 0009). */
  async notify(userId: string, payload: NotifyPayload): Promise<NotificationResource> {
    const notification = newNotification(payload, this.#now())
    this.#rooms.check(userRoom(userId), [{ op: 'upsert', document: { data: notification } }])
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
      this.#rooms.feed(userRoom(userId), ops.slice(i, i + this.limits.maxOps))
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
      this.#report(error)
      return false
    }
  }

  /** Closes each connection, and stops the listener of the bus. */
  close(): void {
    this.#rooms.stop()
    for (const session of [...this.#sessions]) session.transport.close(1001, 'server closed')
  }

  async #change(userId: string, id: string, changes: NotificationChanges) {
    const changed = await this.notifications.update(userId, id, changes)
    if (changed) this.publish(userRoom(userId), { data: changed })
    return changed
  }

  #now(): string {
    return new Date(this.#clock.now()).toISOString()
  }

  /**
   * True when `user` can do `action` in `room`: the rule of the per-user rooms, then the room
   * guards of the modules, then the host `authorize` hook. A module with an HTTP endpoint uses it.
   */
  allows(user: U | null, room: string, action: RoomAction): Promise<boolean> {
    return this.#rules.allows(user, room, action)
  }

  /**
   * Asks again for the `join` right of the sessions in a room, of a user, or of a user in a room.
   * Call it after the change of the rights is stored. The server removes each session with no
   * right from the room and sends an `error` with the `room`, so the session gets nothing more of
   * it (ADR 0045). When the hook throws, the server removes the session too, and its client joins
   * again later. With a bus, the other servers do the same check of their sessions.
   *
   * Gives the number of sessions that this server removed, one for each room. Rejects when the bus
   * fails: then the other servers did not get the check.
   */
  async reauthorize(target: AccessTarget): Promise<number> {
    const { room, user } = target
    if (room === undefined && user === undefined)
      throw new Error('dovetail: reauthorize needs a room or a user')
    const removed = this.#access.run(target)
    try {
      await this.#sendReauthorize(target)
    } finally {
      await removed
    }
    return removed
  }

  async #sendReauthorize({ room, user }: AccessTarget): Promise<void> {
    await this.bus?.publish({
      type: 'reauthorize',
      server: this.id,
      ...(room === undefined ? {} : { room }),
      ...(user === undefined ? {} : { user }),
    })
  }

  #fail(session: Session<U>, message: ClientMessage, error: unknown): void {
    if (error instanceof Refusal) {
      session.send({ type: 'error', ...subject(message), code: error.code, message: error.message })
      return
    }
    this.#report(error)
    session.send({
      type: 'error',
      ...subject(message),
      code: 'internal',
      message: 'Internal error.',
    })
  }

  async #handle(session: Session<U>, message: ClientMessage): Promise<void> {
    if (message.type === 'hello') return this.#hello(session, message.versions, message.token)
    if (session.version === undefined) throw new Refusal('invalid-message', 'Send hello first.')
    switch (message.type) {
      case 'ping':
        return session.send({ type: 'pong', ref: message.id })
      case 'join':
        return this.#join(session, message)
      case 'leave':
        this.#rooms.leave(session, message.room)
        return session.send({ type: 'ack', ref: message.id })
      case 'write':
        return this.#write(session, message)
      case 'signal':
        return this.#signal(session, message)
      case 'awareness':
        return this.#newAwareness(session, message.room, message.state)
      default:
        return this.#docMessage(session, message)
    }
  }

  async #docMessage(session: Session<U>, message: DocUpdateMessage | DocSyncMessage) {
    const { room, doc } = message
    if (message.type === 'doc-update' || message.step === 2)
      return this.#storeUpdate(session, room, doc, message.update)
    this.#rules.checkJoined(session, room)
    return this.#sync(session, room, doc)
  }

  async #newAwareness(session: Session<U>, room: string, state: JsonObject | null): Promise<void> {
    this.#rules.checkJoined(session, room)
    if (state === null) return this.#rooms.awareness(session, room, null)
    const checked = await this.#checkAwareness(session, room, state)
    if (session.closed || !session.rooms.has(room)) return
    this.#rooms.awareness(session, room, checked)
  }

  async #hello(session: Session<U>, versions: number[], token: string | undefined) {
    if (session.version !== undefined) throw new Refusal('invalid-message', 'Send hello once.')
    // Without the signals option, the server speaks version 1 only (ADR 0033).
    const spoken = this.#options.signals ? SUPPORTED_VERSIONS : [1]
    const version = negotiateVersion(versions, spoken)
    if (version === null) {
      const message = `This server speaks the versions ${spoken.join(', ')}.`
      session.send({ type: 'error', code: 'unsupported-version', message })
      return this.#closeLater(session, 1002, 'unsupported version')
    }
    if (this.#options.authenticate) session.user = await this.authenticate(token)
    if (this.#options.authenticate && !session.user) {
      session.send({ type: 'error', code: 'unauthorized', message: 'The token is not valid.' })
      return this.#closeLater(session, 1008, 'unauthorized')
    }
    return this.#welcome(session, version)
  }

  async #welcome(session: Session<U>, version: number): Promise<void> {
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
      this.#report(error)
      return []
    }
  }

  /**
   * Relays a signal to its one target in the room (ADR 0033). The cheap checks come first, so a
   * flood does not call the host hook. A missing target is a silent drop: with more servers, a
   * server cannot know if the target exists, and a peer must not test which sessions exist.
   */
  async #signal(session: Session<U>, message: SignalMessage): Promise<void> {
    const { room, data } = message
    const to = this.#signalTarget(session, message)
    if (!session.signals.take(this.#clock.now())) throw new Refusal('rate-limited', 'Slow down.')
    if (!(await this.#rules.allowsSignals(session.user, room)))
      throw new Refusal('forbidden', 'You cannot send signals in this room.')
    if (session.closed || !session.rooms.has(room)) return
    const user = session.user ? { user: { id: session.user.id } } : {}
    const signal = { type: 'signal', room, from: session.id, ...user, data } as const
    if (this.#rooms.has(room, to)) return this.#rooms.deliverSignal(room, to, signal)
    // A target that is not on this server can be on another server of the bus.
    this.#rooms.toBus({ ...signal, server: this.id, to })
  }

  /** The target of a signal. Throws when the signal is not valid. */
  #signalTarget(session: Session<U>, { id, room, to, data }: SignalMessage): string {
    if ((session.version ?? 1) < SIGNAL_VERSION)
      throw new Refusal('invalid-message', 'A signal needs protocol version 2.')
    if (id === undefined || to === undefined)
      throw new Refusal('invalid-message', 'A signal needs an id and a target.')
    this.#rules.checkJoined(session, room)
    const bytes = new TextEncoder().encode(JSON.stringify(data)).length
    const { maxSignalBytes } = this.limits
    if (bytes > maxSignalBytes)
      throw new Refusal('too-large', `The data of a signal is larger than ${maxSignalBytes} bytes.`)
    return to
  }

  /** Closes after the frames that wait, so the client gets the error before the close. */
  #closeLater(session: Session<U>, code: number, reason: string): void {
    this.#clock.setTimeout(() => session.transport.close(code, reason), 0)
  }

  /** Throws when the session cannot join the room. */
  async #checkJoin(session: Session<U>, name: string): Promise<void> {
    if (!session.rooms.has(name) && session.rooms.size >= this.limits.maxRooms)
      throw new Refusal('rate-limited', `A connection can join ${this.limits.maxRooms} rooms.`)
    if (!(await this.#rules.allows(session.user, name, 'join')))
      throw new Refusal('forbidden', 'You cannot join this room.')
  }

  async #join(session: Session<U>, { id, room: name, since }: JoinMessage) {
    // The hook can give the right that the host took away during it, so a new check asks again.
    let checks: number
    do {
      checks = this.#access.started
      await this.#checkJoin(session, name)
    } while (checks !== this.#access.started)
    if (session.closed) return
    const room = this.#rooms.join(session, name)
    const reset = since !== undefined && !room.canReplay(since)
    const cursor = room.cursor
    session.send({ type: 'ack', ref: id, cursor, ...(reset ? { reset } : {}) })
    if (since === undefined || reset) return this.#snapshots.send(session, name, cursor)
    for (const message of room.replay(name, since, this.limits.maxOps)) session.send(message)
  }

  /** The result of the host hook. With no hook, each write is good. */
  async #hostWrite(session: Session<U>, { id, room, op }: WriteMessage): Promise<WriteResult> {
    const context = { user: session.user, session: session.id, id, room, op }
    return (await this.#options.handleWrite?.(context)) ?? { ok: true }
  }

  async #write(session: Session<U>, message: WriteMessage) {
    const { id, room, op } = message
    await this.#rules.checkWrite(session, room)
    if (isUserRoom(room)) return this.#notificationWrite(session, message)
    if (op.op === 'upsert' && hasNotification(op.document))
      return session.send(reject(id, 403, 'A notification goes only to a per-user room.'))
    const result = await this.#hostWrite(session, message)
    if (!result.ok) {
      return session.send({ type: 'reject', ref: id, status: result.status, errors: result.errors })
    }
    const fed: StoreOp = result.document ? { op: 'upsert', document: result.document } : op
    const cursor = this.#rooms.feed(room, [fed], session)
    session.send({
      type: 'ack',
      ref: id,
      cursor,
      ...(result.document ? { document: result.document } : {}),
    })
  }

  /** A write to the own per-user room changes the read, seen and archived times only. */
  async #notificationWrite(session: Session<U>, { id, room, op }: WriteMessage) {
    const { user } = session
    const data = op.op === 'upsert' ? op.document.data : null
    if (!isNotification(data) || !user)
      return session.send(reject(id, 422, 'A per-user room takes only notification upserts.'))
    const changed = await setTimes(this.notifications, user.id, data)
    if (!changed) return session.send(reject(id, 404, 'Not found'))
    const document = { data: changed }
    const cursor = this.#rooms.feed(room, [{ op: 'upsert', document }], session)
    session.send({ type: 'ack', ref: id, cursor, document })
  }

  async #storeUpdate(session: Session<U>, room: string, doc: string, update: string) {
    await this.#rules.checkWrite(session, room)
    const validate = this.#options.validateUpdate
    if (validate) {
      const context = { user: session.user, session: session.id, room, doc }
      const valid = await Promise.resolve()
        .then(() => validate(fromBase64(update), context))
        .catch(error => void this.#report(error))
      if (valid !== true) throw new Refusal('invalid-message', 'The update is not valid.')
    }
    try {
      await this.#docs.append(room, doc, update)
    } catch (error) {
      if (error instanceof TooLargeError) throw new Refusal('too-large', error.message)
      throw error
    }
    this.#rooms.relay(room, { type: 'doc-update', room, doc, update, origin: session.id }, session)
    this.#rooms.toBus({
      type: 'doc-update',
      server: this.id,
      room,
      doc,
      update,
      origin: session.id,
    })
  }

  async #sync(session: Session<U>, room: string, doc: string) {
    let updates = await this.#docs.load(room, doc)
    // The server can remove the session from the room during the load.
    if (session.closed || !session.rooms.has(room)) return
    if (updates.length === 0) updates = ['']
    else if (updates.length > 1 && this.#options.mergeUpdates) {
      try {
        updates = [toBase64(this.#options.mergeUpdates(updates.map(fromBase64)))]
      } catch (error) {
        // One bad stored update must not make the doc unloadable: send them one by one.
        this.#report(error)
      }
    }
    for (const update of updates) session.send({ type: 'doc-sync', room, doc, step: 2, update })
  }

  /** The state to relay: the one of `authorizeAwareness`, or the state with the user id. */
  async #checkAwareness(session: Session<U>, room: string, state: JsonObject): Promise<JsonObject> {
    const hook = this.#options.authorizeAwareness
    if (hook) {
      const checked = await hook(session.user, room, state)
      if (!isObject(checked))
        throw new Refusal('forbidden', 'You cannot send this awareness state.')
      return checked
    }
    const user = state['user']
    if (!session.user || !isObject(user)) return state
    // The name and the other fields are client data. Only the id comes from the server.
    return { ...state, user: { ...user, id: session.user.id } }
  }
}

/** Makes a Dovetail server. Give each connection to `accept`, or use `dovetailRoutes`. */
export function createDovetailServer<U extends User = User>(
  options: DovetailServerOptions<U> = {},
): DovetailServer<U> {
  return new DovetailServer(options)
}
