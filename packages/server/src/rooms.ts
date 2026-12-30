// The rooms of one server: the store feed, the relay to the members, the awareness states, and the
// bus to the other servers of the app (ADR 0027).
import { SIGNAL_VERSION, parseMessage } from '@dovetail-ts/protocol'
import type { JsonObject, ServerMessage, SignalMessage, StoreOp } from '@dovetail-ts/protocol'
import type { Target } from './access'
import type { BusMessage, ServerBus } from './bus'
import type { ServerClock, ServerLimits, User } from './options'
import { Room } from './room'
import type { Session } from './session'

export interface RoomsOptions {
  /** The id of the server on the bus. */
  id: string
  limits: ServerLimits
  clock: ServerClock
  /** The time in ms after which an awareness state with no update goes. */
  awarenessTimeout: number
  /** True when the server relays signals. */
  signals: boolean
  bus: ServerBus | undefined
  /** Checks the join right of the sessions again, for another server of the bus. */
  reauthorize(target: Target): void
  /** Gets each exception of the bus. */
  report(error: unknown): void
}

export class Rooms<U extends User> {
  readonly #options: RoomsOptions
  readonly #rooms = new Map<string, Room<U>>()
  /** The highest seq of this process, so a new room never gives a cursor again. */
  #highest = 0
  /** Stops the listener of the bus. */
  readonly #unsubscribe: (() => void) | undefined

  constructor(options: RoomsOptions) {
    this.#options = options
    this.#unsubscribe = options.bus?.subscribe(message => this.#fromBus(message))
  }

  /** The rooms in memory. */
  get size(): number {
    return this.#rooms.size
  }

  /** True when the session `id` is in the room on this server. */
  has(name: string, id: string): boolean {
    return this.#rooms.get(name)?.bySession.has(id) ?? false
  }

  /** Stops the listener of the bus. */
  stop(): void {
    this.#unsubscribe?.()
  }

  /** Adds a session to a room. The room stays while it has a member. */
  join(session: Session<U>, name: string): Room<U> {
    const room = this.#room(name)
    this.#options.clock.clearTimeout(room.idle)
    room.members.add(session)
    room.bySession.set(session.id, session)
    session.rooms.add(name)
    return room
  }

  #room(name: string): Room<U> {
    let room = this.#rooms.get(name)
    if (!room)
      this.#rooms.set(name, (room = new Room<U>(this.#options.bus ? `.${this.#options.id}` : '')))
    return room
  }

  /** Throws when the ops do not make a valid feed message, so a client never gets one. */
  check(room: string, ops: StoreOp[]): void {
    const result = parseMessage({ type: 'feed', room, cursor: 'c0', ops }, { from: 'server' })
    if (!result.ok) throw new Error(`dovetail: ${result.error.message}`)
  }

  /**
   * Adds ops to the feed of a room and sends them to its members, but not to `except`. Ops of
   * this server also go to the bus.
   */
  feed(name: string, ops: StoreOp[], except?: Session<U>, fromBus = false): string {
    this.check(name, ops)
    const room = this.#room(name)
    // The cursors of a new room start at the clock (in microseconds), so they are above the
    // cursors of an earlier room of the same name, also in an earlier process (R11).
    // shortcut: each room keeps its log in memory; use a shared store to scale out.
    const start = Math.max(Math.floor(this.#options.clock.now() * 1000), this.#highest)
    room.append(ops, start, this.#options.limits)
    this.#highest = Math.max(this.#highest, room.seq)
    this.#idle(name, room)
    const message: ServerMessage = { type: 'feed', room: name, cursor: room.cursor, ops }
    for (const member of room.members) if (member !== except) member.send(message)
    if (!fromBus) this.toBus({ type: 'feed', server: this.#options.id, room: name, ops })
    return room.cursor
  }

  /** Forgets a room with no members: at once with no log, else after `roomIdleMs`. */
  #idle(name: string, room: Room<U>): void {
    this.#options.clock.clearTimeout(room.idle)
    room.idle = undefined
    if (room.members.size > 0) return
    const forget = () => {
      if (room.members.size > 0 || this.#rooms.get(name) !== room) return
      this.#rooms.delete(name)
      for (const timer of room.remote.values()) this.#options.clock.clearTimeout(timer)
    }
    if (room.log.length === 0) forget()
    else room.idle = this.#options.clock.setTimeout(forget, this.#options.limits.roomIdleMs)
  }

  relay(name: string, message: ServerMessage, except?: Session<U>): void {
    for (const member of this.#rooms.get(name)?.members ?? [])
      if (member !== except) member.send(message)
  }

  leave(session: Session<U>, name: string): void {
    this.clearAwareness(session, name)
    const room = this.#rooms.get(name)
    room?.members.delete(session)
    room?.bySession.delete(session.id)
    session.rooms.delete(name)
    if (room) this.#idle(name, room)
  }

  awareness(session: Session<U>, name: string, state: JsonObject | null): void {
    if (state === null) return this.clearAwareness(session, name)
    const room = this.#room(name)
    const old = room.awareness.get(session)
    if (old) this.#options.clock.clearTimeout(old.timer)
    const timer = this.#options.clock.setTimeout(
      () => this.clearAwareness(session, name),
      this.#options.awarenessTimeout,
    )
    room.awareness.set(session, { state, timer })
    this.relay(name, { type: 'awareness', room: name, clientId: session.id, state }, session)
    this.toBus({
      type: 'awareness',
      server: this.#options.id,
      room: name,
      clientId: session.id,
      state,
    })
  }

  clearAwareness(session: Session<U>, name: string): void {
    const room = this.#rooms.get(name)
    const entry = room?.awareness.get(session)
    if (!room || !entry) return
    this.#options.clock.clearTimeout(entry.timer)
    room.awareness.delete(session)
    this.relay(name, { type: 'awareness', room: name, clientId: session.id, state: null }, session)
    this.toBus({
      type: 'awareness',
      server: this.#options.id,
      room: name,
      clientId: session.id,
      state: null,
    })
  }

  /**
   * Gives a signal to its target when the target is a session of version 2 in the room.
   * Otherwise it drops the signal and tells no one.
   */
  deliverSignal(room: string, to: string, message: SignalMessage): void {
    const target = this.#rooms.get(room)?.bySession.get(to)
    if (!target || target.closed || (target.version ?? 1) < SIGNAL_VERSION) return
    target.send(message)
  }

  /** Sends a change of a room to the other servers. An error goes to `onError`. */
  toBus(message: BusMessage): void {
    const { bus } = this.#options
    if (!bus) return
    try {
      void Promise.resolve(bus.publish(message)).catch(error => this.#options.report(error))
    } catch (error) {
      this.#options.report(error)
    }
  }

  /** Gives a change of another server to the members of the room on this server. */
  #fromBus(message: BusMessage): void {
    if (message.server === this.#options.id) return
    try {
      this.#take(message)
    } catch (error) {
      this.#options.report(error)
    }
  }

  #take(message: BusMessage): void {
    switch (message.type) {
      case 'feed':
        // With no room here, no member and no log need the ops.
        if (this.#rooms.has(message.room)) this.feed(message.room, message.ops, undefined, true)
        return
      case 'doc-update': {
        const { room, doc, update, origin } = message
        return this.relay(room, { type: 'doc-update', room, doc, update, origin })
      }
      case 'awareness':
        return this.#remoteAwareness(message.room, message.clientId, message.state)
      case 'frame':
        // The SSE routes take the frames (ADR 0028).
        return
      case 'signal':
        return this.#signalFromBus(message)
      case 'reauthorize':
        return this.#options.reauthorize(message)
      default:
        throw new Error('dovetail: the bus gave a message of an unknown type')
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
    this.#options.clock.clearTimeout(room.remote.get(clientId))
    room.remote.delete(clientId)
    if (state !== null) {
      const timer = this.#options.clock.setTimeout(
        () => this.#remoteAwareness(name, clientId, null),
        this.#options.awarenessTimeout,
      )
      room.remote.set(clientId, timer)
    }
    this.relay(name, { type: 'awareness', room: name, clientId, state })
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
    this.deliverSignal(room, to, frame)
  }
}
