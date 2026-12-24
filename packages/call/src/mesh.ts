// The mesh transport: one peer connection to each other peer of the call, up to 4 people
// (DEC-4). A larger meeting needs a media server, which the app adds with its own
// `CallTransport` (LiveKit in Inlay).
import type { JsonObject } from '@dovetail-ts/protocol'
import { PeerLink } from './peer-link'
import type { LinkState, RemoteTrack } from './peer-link'
import type {
  IceServerConfig,
  MediaStreamLike,
  MediaTrackLike,
  PeerConnectionFactory,
  Roster,
  RosterEntry,
  Signaling,
  StreamFactory,
  TrackKind,
} from './types'

/** The state of a transport. */
export type TransportState = 'idle' | 'joining' | 'joined' | 'full' | 'unavailable' | 'left'

/** One other peer of the call, and the state of the connection to it. */
export interface CallPeer {
  peer: string
  session: string
  state: LinkState
}

/** What a call transport does. `MeshTransport` implements it. */
export interface CallTransport {
  readonly state: TransportState
  /** Why the transport is `unavailable`. */
  readonly error: string | undefined
  /** True when the signal path works now. */
  readonly ready: boolean
  readonly peers: readonly CallPeer[]
  readonly remoteTracks: readonly RemoteTrack[]
  join(): void
  leave(): void
  /** Sends a local track to each peer. A second track of the same kind replaces the first. */
  publish(kind: TrackKind, track: MediaTrackLike): void
  unpublish(kind: TrackKind): void
  /** Calls `listener` at each change. Returns a function that stops it. */
  subscribe(listener: () => void): () => void
}

/** The timers that the transport uses. */
interface Timers {
  setTimeout(run: () => void, ms: number): unknown
  clearTimeout(id: unknown): void
}

export interface MeshTransportOptions {
  signaling: Signaling
  roster: Roster
  /** The id of the call. Signals of another call are ignored. */
  call: string
  /** The peer id of this client. */
  peer: string
  /**
   * The ICE servers of each new peer connection, or a function that gives them (for example
   * `() => connection.iceServers`). There is no default STUN or TURN server (DEC-7): with none,
   * WebRTC uses host candidates only.
   */
  iceServers?: IceServerConfig[] | (() => IceServerConfig[] | undefined)
  /** The number of people in a call, with this client. Default 4. */
  maxPeers?: number
  /**
   * The time in ms that a link stays after its peer goes from the roster. A peer that reconnects
   * comes back with a new session and the same peer id, and keeps its link. Default 10 000.
   */
  leaveGrace?: number
  createPeerConnection?: PeerConnectionFactory
  createStream?: StreamFactory
  clock?: Timers
  onError?(error: unknown): void
}

interface Entry {
  link: PeerLink
  session: string
  /** The last session of the peer that the roster showed, or the first session. */
  shown: string
  /** The timer of the removal of a peer that is not in the roster. */
  leaving: unknown
  /** The last description for the peer and the candidates after it, to send them again. */
  sent: JsonObject[]
}

const browserPeerConnection: PeerConnectionFactory = config => new RTCPeerConnection(config)
const browserStream: StreamFactory = () => new MediaStream()

/** The states that take the signals of the other peers. */
const IN_CALL: readonly TransportState[] = ['joining', 'joined', 'full']

/** A call transport with one peer connection to each other peer. */
export class MeshTransport implements CallTransport {
  readonly maxPeers: number
  #state: TransportState = 'idle'
  #error: string | undefined
  /** True when the signal path worked at the last update. */
  #ready = false
  readonly #options: MeshTransportOptions
  readonly #clock: Timers
  readonly #links = new Map<string, Entry>()
  readonly #local = new Map<TrackKind, { track: MediaTrackLike; stream: MediaStreamLike }>()
  readonly #listeners = new Set<() => void>()
  #stops: (() => void)[] = []

  constructor(options: MeshTransportOptions) {
    this.#options = options
    this.#clock = options.clock ?? globalThis
    this.maxPeers = options.maxPeers ?? 4
  }

  get state(): TransportState {
    return this.#state
  }

  get error(): string | undefined {
    return this.#error
  }

  get ready(): boolean {
    return this.#options.signaling.ready
  }

  get peers(): CallPeer[] {
    return [...this.#links.values()].map(({ link, session }) => ({
      peer: link.remote,
      session,
      state: link.state,
    }))
  }

  get remoteTracks(): RemoteTrack[] {
    return [...this.#links.values()].flatMap(({ link }) => link.remoteTracks)
  }

  /** The link to a peer, or undefined. For tests and tools. */
  link(peer: string): PeerLink | undefined {
    return this.#links.get(peer)?.link
  }

  join(): void {
    if (this.#state !== 'idle') return
    this.#state = 'joining'
    const { signaling, roster } = this.#options
    this.#stops = [
      signaling.onChange(() => this.#update()),
      signaling.subscribe((from, data) => this.#signal(from, data)),
      roster.subscribe(() => this.#update()),
    ]
    this.#update()
  }

  leave(): void {
    if (this.#state === 'left') return
    this.#state = 'left'
    for (const stop of this.#stops.splice(0)) stop()
    for (const peer of [...this.#links.keys()]) this.#remove(peer)
    this.#emit()
  }

  publish(kind: TrackKind, track: MediaTrackLike): void {
    const old = this.#local.get(kind)
    const stream = old?.stream ?? (this.#options.createStream ?? browserStream)()
    this.#local.set(kind, { track, stream })
    for (const { link } of this.#links.values()) link.publish(kind, track, stream)
    this.#emit()
  }

  unpublish(kind: TrackKind): void {
    if (!this.#local.delete(kind)) return
    for (const { link } of this.#links.values()) link.unpublish(kind)
    this.#emit()
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** Makes the links of the roster, and removes the links of the peers that left. */
  #update(): void {
    if (this.#state === 'idle' || this.#state === 'left') return
    const { signaling, roster } = this.#options
    // The signals can go again after a time when they did not arrive.
    const back = signaling.ready && !this.#ready
    this.#ready = signaling.ready
    if (signaling.unavailable !== undefined) {
      this.#state = 'unavailable'
      this.#error = signaling.unavailable
      this.#emit()
      return
    }
    const entries = roster.entries
    const opened = this.#fill(entries.length + 1) || back
    this.#scheduleLeaves(new Set(entries.map(entry => entry.peer)))
    this.#syncPresent(entries, signaling.ready, opened)
    this.#emit()
  }

  /**
   * Updates the links of the peers in the roster, and makes a link for a new peer. `opened` is
   * true when the signals can go again after a time when they could not.
   */
  #syncPresent(entries: readonly RosterEntry[], ready: boolean, opened: boolean): void {
    for (const entry of entries) {
      const found = this.#links.get(entry.peer)
      if (found) this.#syncFound(found, entry.session, opened)
      else if (ready) this.#addPresent(entry)
    }
  }

  /** Keeps the link of a peer in the roster, and sends the signals that it can have missed. */
  #syncFound(found: Entry, session: string, opened: boolean): void {
    const moved = found.shown !== session
    found.session = found.shown = session
    this.#clock.clearTimeout(found.leaving)
    found.leaving = undefined
    if (opened || moved) this.#sendAgain(found)
  }

  /** Makes the link of a new peer. In a full mesh, it takes the place of a peer that left. */
  #addPresent({ peer, session }: RosterEntry): void {
    if (this.#links.size + 1 >= this.maxPeers) {
      const gone = [...this.#links].find(([, entry]) => entry.leaving !== undefined)
      if (gone) this.#remove(gone[0])
    }
    this.#add(peer, session)
  }

  /**
   * Sends the open offer again, with its candidates. With no open offer, only the candidates go
   * again: the peer sends its own offer again when it did not get the answer.
   */
  #sendAgain({ link, session, sent }: Entry): void {
    const offers = link.connection.signalingState === 'have-local-offer'
    if (!offers && link.state === 'connected') return
    for (const message of sent) if (offers || !message['description']) this.#post(session, message)
  }

  /**
   * Sets the state for a call of `people`. True when the mesh is no longer full: a full mesh did
   * not take each offer of this client.
   */
  #fill(people: number): boolean {
    const wasFull = this.#state === 'full'
    const path = this.ready ? 'joined' : 'joining'
    this.#state = people > this.maxPeers ? 'full' : path
    return wasFull && this.#state === 'joined'
  }

  /** Starts the leave timer of each link whose peer is not in the roster. */
  #scheduleLeaves(present: ReadonlySet<string>): void {
    for (const [peer, entry] of this.#links) {
      if (present.has(peer) || entry.leaving !== undefined) continue
      entry.leaving = this.#clock.setTimeout(
        () => this.#remove(peer),
        this.#options.leaveGrace ?? 10_000,
      )
    }
  }

  /** A signal of another peer. It can come before the roster shows the peer. */
  #signal(from: string, data: JsonObject): void {
    if (!IN_CALL.includes(this.#state)) return
    const peer = this.#sender(data)
    if (peer === undefined) return
    let entry = this.#links.get(peer)
    if (entry) entry.session = from
    else entry = this.#add(peer, from)
    void entry?.link.receive(data)
  }

  /** The peer that sent a signal to this client in this call, or undefined for another signal. */
  #sender({ call, from, to }: JsonObject): string | undefined {
    const { call: own, peer } = this.#options
    if (call !== own || to !== peer) return undefined
    return typeof from === 'string' && from !== '' && from !== peer ? from : undefined
  }

  #add(peer: string, session: string): Entry | undefined {
    if (this.#links.size + 1 >= this.maxPeers) return undefined
    const { iceServers } = this.#options
    const servers = (typeof iceServers === 'function' ? iceServers() : iceServers) ?? []
    const connection = (this.#options.createPeerConnection ?? browserPeerConnection)({
      iceServers: servers,
    })
    const link = new PeerLink({
      self: this.#options.peer,
      remote: peer,
      connection,
      send: message => this.#send(peer, message),
      onChange: () => this.#emit(),
      ...(this.#options.onError ? { onError: this.#options.onError } : {}),
    })
    const entry: Entry = { link, session, shown: session, leaving: undefined, sent: [] }
    this.#links.set(peer, entry)
    for (const [kind, { track, stream }] of this.#local) entry.link.publish(kind, track, stream)
    return entry
  }

  #send(remote: string, message: JsonObject): void {
    const { call, peer } = this.#options
    const entry = this.#links.get(remote)
    if (!entry) return
    const signal = { ...message, call, from: peer, to: remote }
    if (message['description']) entry.sent = []
    entry.sent.push(signal)
    this.#post(entry.session, signal)
  }

  #post(session: string, signal: JsonObject): void {
    const { signaling } = this.#options
    if (!signaling.ready) return
    try {
      signaling.send(session, signal)
    } catch (error) {
      ;(this.#options.onError ?? console.error)(error)
    }
  }

  #remove(peer: string): void {
    const entry = this.#links.get(peer)
    if (!entry) return
    this.#clock.clearTimeout(entry.leaving)
    this.#links.delete(peer)
    entry.link.close()
    this.#emit()
  }

  #emit(): void {
    for (const listener of [...this.#listeners]) listener()
  }
}
