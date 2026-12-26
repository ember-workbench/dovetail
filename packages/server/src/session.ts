// One connection of the server: its user, its rooms, its queue and its rate limits.
import type { ErrorCode, ServerMessage, ServerTransport } from '@dovetail-ts/protocol'
import type { User } from './options'

/** A rate limit: `perSecond` events, with at most `burst` events at once. */
export class Rate {
  #tokens: number
  #counted: number

  constructor(
    readonly perSecond: number,
    readonly burst: number,
    now: number,
  ) {
    this.#tokens = burst
    this.#counted = now
  }

  /** Takes one event at the time `now`. False when there is none. */
  take(now: number): boolean {
    // The clock of the host can go back.
    const seconds = Math.max(0, now - this.#counted) / 1000
    this.#tokens = Math.min(this.burst, this.#tokens + seconds * this.perSecond)
    this.#counted = now
    if (this.#tokens < 1) return false
    this.#tokens--
    return true
  }
}

export class Session<U extends User> {
  version: number | undefined
  closed = false
  user: U | null = null
  rooms = new Set<string>()
  queue = Promise.resolve()
  /** The frames in the queue. */
  pending = 0
  helloTimer: unknown

  constructor(
    readonly id: string,
    readonly transport: ServerTransport,
    /** The rate limit of the frames. */
    readonly frames: Rate,
    /** The rate limit of the signals. */
    readonly signals: Rate,
  ) {}

  /**
   * The feed messages of each room whose snapshot the server reads now. They go out after the
   * snapshot, so a change that comes during the read is not lost under the older snapshot.
   */
  held = new Map<string, ServerMessage[]>()

  /** Starts to hold the feed messages of a room. False when the session holds them already. */
  hold(room: string): boolean {
    if (this.held.has(room)) return false
    this.held.set(room, [])
    return true
  }

  /** Ends the hold of a room. Gives the messages that wait. */
  release(room: string): ServerMessage[] {
    const waiting = this.held.get(room) ?? []
    this.held.delete(room)
    return waiting
  }

  send(message: ServerMessage): void {
    const waiting = message.type === 'feed' ? this.held.get(message.room) : undefined
    if (waiting) waiting.push(message)
    else this.sendNow(message)
  }

  sendNow(message: ServerMessage): void {
    if (this.transport.isOpen) this.transport.send(message)
  }
}

/** A refusal that goes to the client as an `error` message. */
export class Refusal extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message)
  }
}
