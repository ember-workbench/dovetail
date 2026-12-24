// One call: a Switchyard statechart (lobby, joining, connected, reconnecting, left) on a
// `CallTransport`, and the local tracks of the user (ADR 0033).
import { Machine, State, transition } from '@switchyard-ts/core'
import type { ChannelPresence } from './channel-presence'
import type { RemoteTrack } from './peer-link'
import type { CallTransport } from './mesh'
import type { MediaTrackLike, TrackKind } from './types'

/** The states of a call. */
export class CallState extends State {
  declare private readonly brand: never
  static Lobby = CallState.of('lobby')
  static Joining = CallState.of('joining')
  static Connected = CallState.of('connected')
  static Reconnecting = CallState.of('reconnecting')
  static Left = CallState.of('left')
}

const S = CallState

/**
 * The statechart of one call. `connected` means that the signal path works and each link is
 * connected (or the call has no other peer). `reconnecting` means that the signal path closed or
 * a link lost its connection: the media of the other links can stay. `left` is the end, also when
 * the server cannot carry calls (`error`).
 */
export class CallMachine extends Machine<CallState> {
  /** Why the call ended, when it could not start. */
  error: string | undefined

  @transition({ from: S.Lobby, to: S.Joining })
  join(): void {}

  @transition({ from: [S.Joining, S.Reconnecting], to: S.Connected })
  connected(): void {}

  @transition({ from: S.Connected, to: S.Reconnecting })
  lost(): void {}

  /** The server cannot carry calls. */
  @transition({ from: [S.Lobby, S.Joining], to: S.Left })
  unavailable(reason: string): void {
    this.error = reason
  }

  @transition({ from: [S.Lobby, S.Joining, S.Connected, S.Reconnecting], to: S.Left })
  leave(): void {}
}

export interface CallOptions {
  transport: CallTransport
  /** The presence on the data channels, when the call has it (WI-C4). */
  channelPresence?: ChannelPresence
  /**
   * Called once when the call ends, after the transport leaves: at `leave()`, or when the server
   * cannot carry calls.
   */
  onLeave?(): void
}

/** `broken`: the signal path or a link lost its connection. `up`: the path and each link work. */
function health({ ready, peers }: CallTransport): { broken: boolean; up: boolean } {
  const states = peers.map(peer => peer.state)
  return {
    broken: !ready || states.some(s => s === 'disconnected' || s === 'failed'),
    up: ready && states.every(s => s === 'connected' || s === 'closed'),
  }
}

/**
 * The object that an app uses for one call. The app gives the local tracks (from
 * `getUserMedia` or `getDisplayMedia`), and reads the remote tracks and the state.
 */
export class Call {
  readonly machine = new CallMachine()
  readonly transport: CallTransport
  /** The presence on the data channels, or undefined when it is off (the default). */
  readonly channelPresence: ChannelPresence | undefined
  readonly #options: CallOptions
  readonly #local = new Map<TrackKind, MediaTrackLike>()
  readonly #listeners = new Set<() => void>()
  #stop: (() => void) | undefined

  constructor(options: CallOptions) {
    this.#options = options
    this.transport = options.transport
    this.channelPresence = options.channelPresence
    this.machine.subscribe(() => this.#emit())
  }

  get state(): CallState {
    return this.machine.state
  }

  /** Why the call could not start, or undefined. */
  get error(): string | undefined {
    return this.machine.error
  }

  /** True when the call has more people than the transport takes. The app can move it. */
  get full(): boolean {
    return this.transport.state === 'full'
  }

  get peers(): CallTransport['peers'] {
    return this.transport.peers
  }

  get remoteTracks(): readonly RemoteTrack[] {
    return this.transport.remoteTracks
  }

  /** The local track of `kind`, or undefined. */
  local(kind: TrackKind): MediaTrackLike | undefined {
    return this.#local.get(kind)
  }

  /** Joins the call. */
  join(): void {
    if (!this.machine.can.join) return
    this.machine.join()
    this.#stop = this.transport.subscribe(() => this.#update())
    this.transport.join()
    this.#update()
  }

  /** Leaves the call. The local tracks stay with the app, which stops them. */
  leave(): void {
    if (!this.machine.can.leave) return
    this.#stop?.()
    this.transport.leave()
    this.machine.leave()
    this.#options.onLeave?.()
  }

  /** Sends a local track. A track of a kind that the call has replaces the old one. */
  publish(kind: TrackKind, track: MediaTrackLike): void {
    this.#local.set(kind, track)
    this.transport.publish(kind, track)
    this.#emit()
  }

  /** Puts a new track in place of the track of `kind`, with no new negotiation. */
  replace(kind: TrackKind, track: MediaTrackLike): void {
    this.publish(kind, track)
  }

  /** Stops sending the track of `kind`. */
  unpublish(kind: TrackKind): void {
    if (!this.#local.delete(kind)) return
    this.transport.unpublish(kind)
    this.#emit()
  }

  /** Mutes or unmutes the track of `kind`. A muted track sends silence or black frames. */
  mute(kind: TrackKind, muted: boolean): void {
    const track = this.#local.get(kind)
    if (!track) return
    track.enabled = !muted
    this.#emit()
  }

  /** True when the track of `kind` is muted, or when there is no such track. */
  muted(kind: TrackKind): boolean {
    return !(this.#local.get(kind)?.enabled ?? false)
  }

  /** Calls `listener` at each change of the state, the peers or the tracks. */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** Moves the statechart from the state of the transport and its links. */
  #update(): void {
    if (this.transport.state === 'unavailable' && this.machine.can.unavailable) {
      this.#stop?.()
      this.transport.leave()
      this.machine.unavailable(this.transport.error ?? 'calls are not available')
      this.#options.onLeave?.()
      return
    }
    const { broken, up } = health(this.transport)
    if (this.machine.matches(S.Connected) && broken) this.machine.lost()
    else if (this.machine.can.connected && up) this.machine.connected()
    this.#emit()
  }

  #emit(): void {
    for (const listener of [...this.#listeners]) listener()
  }
}
