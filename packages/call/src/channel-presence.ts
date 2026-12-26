// Presence on the data channels of a call (WI-C4, option B of ADR 0033). The awareness states
// of a room also go directly between the peers, for a lower delay. The server stays the
// authority:
//
// - Each peer still sends each state to the server (`linkAwareness` does that), so a closed
//   channel loses nothing: the server path carries the next state (FR-C3).
// - A receiver takes a channel state only from a session that the server has shown, and takes
//   its user id only from the server state of that session.
// - A server state that the channel gave before a newer channel state is late, so it does not
//   replace the newer state. Each other server state wins.
//
// No document update goes on a channel (option B).
import type { Connection } from '@dovetail-ts/core'
import { parseMessage } from '@dovetail-ts/protocol'
import type { JsonObject, JsonValue } from '@dovetail-ts/protocol'
import type { CallPeer } from './mesh'
import type { PeerLink } from './peer-link'
import type { DataChannelLike } from './types'

/** The parts of a `DocAwareness` that the presence uses. `JsonAwareness` fits. */
export interface AwarenessLike {
  readonly clientId: string
  getLocalState(): JsonObject | null
  getStates(): Map<string, JsonObject>
  applyRemoteState(clientId: string, state: JsonObject | null): void
  onChange(listener: (change: { local: boolean }) => void): () => void
}

/**
 * The awareness states that the server relays. The listener must run after the state is in the
 * awareness (after `linkAwareness`).
 */
export interface ServerAwarenessSource {
  subscribe(listener: (clientId: string, state: JsonObject | null) => void): () => void
}

/** The links of a call. `MeshTransport` fits. */
export interface ChannelSource {
  readonly peers: readonly CallPeer[]
  link(peer: string): PeerLink | undefined
  subscribe(listener: () => void): () => void
}

export interface ChannelPresenceOptions {
  awareness: AwarenessLike
  server: ServerAwarenessSource
  transport: ChannelSource
  /** The largest message on a channel, in UTF-8 bytes. A larger one is ignored. Default 65 536. */
  maxBytes?: number
}

/**
 * The awareness relays of the server in `room`. Make it after the `PresenceRoom` or the doc
 * session of the room, so its listener runs after `linkAwareness`.
 */
export function connectionAwareness(connection: Connection, room: string): ServerAwarenessSource {
  return {
    subscribe: listener =>
      connection.onMessage('awareness', message => {
        if (message.room === room && message.clientId !== undefined)
          listener(message.clientId, message.state)
      }),
  }
}

/** The text of JSON with the keys in order, so two equal states give the same text. */
function stable(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  if (typeof value === 'object' && value !== null)
    return `{${Object.keys(value)
      .sort()
      .map(key => `${JSON.stringify(key)}:${stable(value[key] ?? null)}`)
      .join(',')}}`
  return JSON.stringify(value)
}

const isObject = (value: JsonValue | undefined): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The value of a JSON text, or undefined when the text is wrong. */
function readJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** The number of channel states of each session that the stale check keeps. */
const HISTORY = 16

export class ChannelPresence {
  /** The messages that this side sent on a channel. */
  sent = 0
  /** The channel states that this side applied. */
  applied = 0
  /** The channel messages that this side did not apply. */
  ignored = 0

  readonly #options: ChannelPresenceOptions
  readonly #encoder = new TextEncoder()
  /** The channels with listeners, so a channel gets them once. */
  readonly #channels = new WeakSet<DataChannelLike>()
  /** The last server state of each session. */
  readonly #server = new Map<string, JsonObject>()
  /** The last channel states of each session, with their text, newest last. */
  readonly #history = new Map<string, { text: string; state: JsonObject }[]>()
  /** The last sequence number on each channel. A peer that loads its page again starts at 1. */
  readonly #seq = new WeakMap<DataChannelLike, number>()
  #nextSeq = 0
  #applying = false
  #stops: (() => void)[]

  constructor(options: ChannelPresenceOptions) {
    this.#options = options
    const { awareness, server, transport } = options
    for (const [id, state] of awareness.getStates())
      if (id !== awareness.clientId) this.#server.set(id, state)
    this.#stops = [
      awareness.onChange(change => {
        if (change.local) this.#broadcast()
      }),
      server.subscribe((id, state) => this.#fromServer(id, state)),
      transport.subscribe(() => this.#attach()),
    ]
    this.#attach()
  }

  destroy(): void {
    for (const stop of this.#stops.splice(0)) stop()
  }

  /** Adds the listeners to the channel of each new link. */
  #attach(): void {
    for (const { peer } of this.#options.transport.peers) {
      const channel = this.#options.transport.link(peer)?.channel
      if (!channel || this.#channels.has(channel)) continue
      this.#channels.add(channel)
      channel.addEventListener('open', () => {
        if (this.#stops.length > 0) this.#send(channel)
      })
      channel.addEventListener('message', ({ data }) => {
        if (this.#stops.length > 0) this.#receive(peer, channel, data)
      })
      if (channel.readyState === 'open') this.#send(channel)
    }
  }

  #broadcast(): void {
    for (const { peer } of this.#options.transport.peers) {
      const channel = this.#options.transport.link(peer)?.channel
      if (channel?.readyState === 'open') this.#send(channel)
    }
  }

  #send(channel: DataChannelLike): void {
    const state = this.#options.awareness.getLocalState()
    if (state === null) return
    try {
      channel.send(JSON.stringify({ t: 'awareness', seq: ++this.#nextSeq, state }))
      this.sent++
    } catch {
      // The channel closed. The server path carries the state.
    }
  }

  #receive(peer: string, channel: DataChannelLike, data: unknown): void {
    const state = this.#read(channel, data)
    const session = this.#options.transport.peers.find(p => p.peer === peer)?.session
    const known = session === undefined ? undefined : this.#server.get(session)
    if (!state || session === undefined || !known) {
      this.ignored++
      return
    }
    const stamped = this.#stamp(state, known)
    const history = this.#history.get(session) ?? []
    history.push({ text: stable(stamped), state: stamped })
    if (history.length > HISTORY) history.shift()
    this.#history.set(session, history)
    this.#apply(session, stamped)
    this.applied++
  }

  /** The state of a channel message, or undefined when the message is not valid. */
  #read(channel: DataChannelLike, data: unknown): JsonObject | undefined {
    const frame = this.#parse(data)
    if (!frame || frame.seq <= (this.#seq.get(channel) ?? 0)) return undefined
    // The checks of the protocol for an awareness state: a JSON object, with the depth limit.
    const parsed = parseMessage(
      { type: 'awareness', room: 'channel', state: frame.state },
      { from: 'server' },
    )
    if (!parsed.ok || parsed.message.type !== 'awareness' || parsed.message.state === null)
      return undefined
    this.#seq.set(channel, frame.seq)
    return parsed.message.state
  }

  /** The sequence number and the state of a channel frame, or undefined when the frame is wrong. */
  #parse(data: unknown): { seq: number; state: unknown } | undefined {
    if (typeof data !== 'string') return undefined
    if (this.#encoder.encode(data).length > (this.#options.maxBytes ?? 65_536)) return undefined
    const value = readJson(data)
    if (!isRecord(value)) return undefined
    const { t, seq, state } = value
    if (t !== 'awareness' || typeof seq !== 'number' || !Number.isInteger(seq)) return undefined
    return { seq, state }
  }

  /**
   * Sets `state.user.id` to the user id of the server state of the session, as the server does.
   * With no user id in the server state, the channel state gets no user id.
   */
  #stamp(state: JsonObject, server: JsonObject): JsonObject {
    const user = state['user']
    if (!isObject(user)) return state
    const serverUser = server['user']
    const id = isObject(serverUser) ? serverUser['id'] : undefined
    if (typeof id === 'string') return { ...state, user: { ...user, id } }
    const rest: JsonObject = {}
    for (const [key, value] of Object.entries(user)) if (key !== 'id') rest[key] = value
    return { ...state, user: rest }
  }

  #fromServer(session: string, state: JsonObject | null): void {
    if (this.#applying) return
    if (state === null) {
      this.#server.delete(session)
      this.#history.delete(session)
      return
    }
    this.#server.set(session, state)
    const history = this.#history.get(session)
    if (!history || history.length === 0) return
    this.#compare(session, stable(state), history)
  }

  /** Compares the text of a server state with the channel states of the session. */
  #compare(session: string, text: string, history: { text: string; state: JsonObject }[]): void {
    const index = history.map(entry => entry.text).lastIndexOf(text)
    const newest = history.at(-1)
    if (index === -1) {
      // A state that the channel never gave: the server is the authority.
      this.#history.delete(session)
    } else if (index < history.length - 1 && newest !== undefined) {
      // A late copy of an older channel state: keep the newer one.
      this.#apply(session, newest.state)
    }
  }

  #apply(session: string, state: JsonObject): void {
    this.#applying = true
    try {
      this.#options.awareness.applyRemoteState(session, state)
    } finally {
      this.#applying = false
    }
  }
}
