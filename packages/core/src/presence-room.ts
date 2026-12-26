// Presence without a document (ADR 0015): who is in a room, their status, typing and pointer.
// The avatar stack, the live cursors and the typing indicator (M4) use it. It has no framework
// code: a host wraps `state` and `subscribe` to make them reactive.
import { JsonAwareness } from '@dovetail-ts/crdt'
import type { DocAwareness, JsonObject, JsonValue } from '@dovetail-ts/crdt'
import { linkAwareness } from './awareness-link'
import type { Timers } from './backoff'
import type { Connection } from './connection'

/** The user that a client shows to the others. */
export interface PresenceUser {
  id: string
  name: string
  /**
   * The color of the avatar and the pointer: a hex color (`#rgb`, `#rgba`, `#rrggbb` or
   * `#rrggbbaa`). A peer with another value shows gray.
   */
  color: string
  /** An `https:` URL. A peer avatar with another scheme is dropped. */
  avatarUrl?: string
}

export type PresenceStatus = 'online' | 'away'

/** A pointer position, relative to a container that all clients have (for example in px). */
export interface PresencePointer {
  x: number
  y: number
}

/** The presence of one client. */
export interface Presence {
  user: PresenceUser
  status: PresenceStatus
  typing: boolean
  /** The pointer in the container, or null when it is not in it. */
  pointer: PresencePointer | null
  /** The other JSON fields of the client, from `set()`. */
  extra: JsonObject
}

/** The presence of a remote client. `clientId` is its session id. */
export interface PresencePeer extends Presence {
  clientId: string
}

/** The state of a presence room. Each change makes a new object. */
export interface PresenceState {
  self: Presence
  /** The remote clients with a valid user, in the order they came. */
  peers: PresencePeer[]
}

interface PresenceTiming {
  user: PresenceUser
  /** The timers. The default is the global scope. */
  clock?: Timers
  /** The idle time in ms after which the status is `away`. Default 60 000. */
  awayAfter?: number
  /** The time in ms after the last `typing()` after which typing stops. Default 3 000. */
  typingTimeout?: number
  /** The smallest time in ms between two pointer sends. Default 50. */
  pointerThrottle?: number
}

/**
 * Give `connection` and `room` for a room without a document: the presence room joins the
 * room and owns its awareness. Give `awareness` (`docSession.handle.awareness`) for a room
 * with a document: the doc session owns the room awareness, and other fields stay.
 */
export type PresenceRoomOptions = PresenceTiming &
  (
    | {
        connection: Connection
        room: string
        /** The time in ms between two sends of the local state. Default 15 000. */
        awarenessRenewal?: number
      }
    | { awareness: DocAwareness }
  )

const FIELDS = ['user', 'status', 'typing', 'pointer']
/** Keys that could change a prototype. They never go into `extra`. */
const UNSAFE = ['__proto__', 'constructor', 'prototype']
/** The color of a peer whose color is not a hex color. */
const FALLBACK_COLOR = '#6b7280'

/**
 * True when `color` is a hex color: `#rgb`, `#rgba`, `#rrggbb` or `#rrggbbaa`. A remote color
 * goes into a style, so only this form passes, and never a value such as `url(...)`.
 */
export function isHexColor(color: unknown): color is string {
  return typeof color === 'string' && /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(color)
}

const isHttps = (url: string): boolean => {
  try {
    return new URL(url).protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Reads the presence in a remote awareness state. Remote states are not trusted: a state
 * without a valid user gives null, and a field that is not valid gets its default.
 */
export function readPresence(state: JsonObject): Presence | null {
  const user = state['user']
  if (!isObject(user)) return null
  const { id, name, color, avatarUrl } = user
  if (typeof id !== 'string' || typeof name !== 'string' || typeof color !== 'string') return null
  // `fromEntries` defines own keys, so a `__proto__` key cannot set the prototype.
  const extra: JsonObject = Object.fromEntries(
    Object.entries(state).filter(([key]) => !FIELDS.includes(key) && !UNSAFE.includes(key)),
  )
  return {
    user: {
      id,
      name,
      color: isHexColor(color) ? color : FALLBACK_COLOR,
      ...(typeof avatarUrl === 'string' && isHttps(avatarUrl) ? { avatarUrl } : {}),
    },
    status: state['status'] === 'away' ? 'away' : 'online',
    typing: state['typing'] === true,
    pointer: readPointer(state['pointer']),
    extra,
  }
}

function readPointer(value: JsonValue | undefined): PresencePointer | null {
  if (!isObject(value)) return null
  const { x, y } = value
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  return { x: x as number, y: y as number }
}

function isObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The presence of the clients in one room: the local state, the remote states and events. */
export class PresenceRoom {
  /** The awareness that holds the states. */
  readonly awareness: DocAwareness
  #self: Presence
  #state: PresenceState
  #listeners = new Set<(state: PresenceState) => void>()
  #stops: (() => void)[] = []
  readonly #clock: Timers
  readonly #options: PresenceRoomOptions
  #idle: unknown
  #typing: unknown
  #throttle: unknown
  #pointerWaits = false
  /** The extra fields of the last push, so the next push can remove the old ones. */
  #pushedExtra: string[] = []

  constructor(options: PresenceRoomOptions) {
    this.#options = options
    this.#clock = options.clock ?? globalThis
    this.#self = { user: options.user, status: 'online', typing: false, pointer: null, extra: {} }
    if ('awareness' in options) {
      this.awareness = options.awareness
    } else {
      this.awareness = new JsonAwareness(globalThis.crypto.randomUUID())
      const { connection, room, awarenessRenewal } = options
      // The stops run in reverse order, so the room is released last: after the null state.
      this.#stops.push(
        connection.retain(room),
        linkAwareness(connection, room, this.awareness, {
          clock: this.#clock,
          ...(awarenessRenewal === undefined ? {} : { renewEvery: awarenessRenewal }),
        }),
      )
    }
    this.#state = { self: this.#self, peers: [] }
    this.#stops.push(this.awareness.onChange(change => !change.local && this.#emit()))
    this.#push()
    this.#awake()
    this.#emit()
  }

  /** The state now. Each change makes a new object, so a host can compare it. */
  get state(): PresenceState {
    return this.#state
  }

  /** Calls `listener` after each change of the state. Returns a function that stops it. */
  subscribe(listener: (state: PresenceState) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** Marks the user as active: the status is `online` until the next idle time. */
  activity(): void {
    this.#awake()
    if (this.#self.status === 'online') return
    this.#update({ status: 'online' })
  }

  /** Sets the pointer, or null when it leaves the container. The sends are throttled. */
  setPointer(pointer: PresencePointer | null): void {
    this.#awake()
    this.#self = { ...this.#self, status: 'online', pointer }
    this.#emit()
    if (this.#throttle !== undefined) {
      this.#pointerWaits = true
      return
    }
    this.#push()
    this.#startThrottle()
  }

  /** Call it at each keystroke: typing is true until the typing time passes with no call. */
  typing(): void {
    this.#awake()
    this.#clock.clearTimeout(this.#typing)
    this.#typing = this.#clock.setTimeout(
      () => this.stopTyping(),
      this.#options.typingTimeout ?? 3000,
    )
    if (!this.#self.typing || this.#self.status !== 'online') {
      this.#update({ typing: true, status: 'online' })
    }
  }

  /** Stops typing at once, for example when the message is sent. */
  stopTyping(): void {
    this.#clock.clearTimeout(this.#typing)
    if (this.#self.typing) this.#update({ typing: false })
  }

  /** Sets other JSON fields of the local state. A null value removes a field. */
  set(fields: JsonObject): void {
    const extra = { ...this.#self.extra }
    for (const [key, value] of Object.entries(fields)) {
      if (FIELDS.includes(key) || UNSAFE.includes(key)) continue
      if (value === null) delete extra[key]
      else extra[key] = value
    }
    this.#update({ extra })
  }

  /**
   * Stops the timers, and leaves the room or removes the presence fields of the awareness. On
   * the awareness of a document, `user` stays: the editor carets use it for the name and color.
   */
  destroy(): void {
    for (const timer of [this.#idle, this.#typing, this.#throttle]) this.#clock.clearTimeout(timer)
    for (const stop of this.#stops.splice(0).reverse()) stop()
    this.#listeners.clear()
    if ('awareness' in this.#options) {
      const user = this.awareness.getLocalState()?.['user']
      this.awareness.setLocalState({ ...this.#kept(), ...(user === undefined ? {} : { user }) })
    }
  }

  #update(change: Partial<Presence>): void {
    this.#self = { ...this.#self, ...change }
    this.#push()
    this.#emit()
  }

  #awake(): void {
    this.#clock.clearTimeout(this.#idle)
    this.#idle = this.#clock.setTimeout(
      () => this.#update({ status: 'away' }),
      this.#options.awayAfter ?? 60_000,
    )
  }

  #startThrottle(): void {
    this.#throttle = this.#clock.setTimeout(() => {
      this.#throttle = undefined
      if (!this.#pointerWaits) return
      this.#pointerWaits = false
      this.#push()
      this.#startThrottle()
    }, this.#options.pointerThrottle ?? 50)
  }

  /** Writes the local presence to the awareness, and keeps the fields of other code. */
  #push(): void {
    const { user, status, typing, pointer, extra } = this.#self
    const kept = this.#kept()
    this.#pushedExtra = Object.keys(extra)
    const { id, name, color, avatarUrl } = user
    this.awareness.setLocalState({
      ...kept,
      ...extra,
      user: { id, name, color, ...(avatarUrl === undefined ? {} : { avatarUrl }) },
      status,
      typing,
      pointer: pointer ? { ...pointer } : null,
    })
  }

  /** The fields of the local awareness state that other code (editor carets) owns. */
  #kept(): JsonObject {
    const kept: JsonObject = {}
    for (const [key, value] of Object.entries(this.awareness.getLocalState() ?? {})) {
      if (!FIELDS.includes(key) && !this.#pushedExtra.includes(key)) kept[key] = value
    }
    return kept
  }

  #emit(): void {
    const peers: PresencePeer[] = []
    for (const [clientId, state] of this.awareness.getStates()) {
      if (clientId === this.awareness.clientId) continue
      const presence = readPresence(state)
      if (presence) peers.push({ clientId, ...presence })
    }
    this.#state = { self: this.#self, peers }
    for (const listener of [...this.#listeners]) listener(this.#state)
  }
}
