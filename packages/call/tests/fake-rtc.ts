// A small in-memory model of `RTCPeerConnection` for the unit tests of the call core. It models
// the signaling states of offer and answer, the implicit rollback of an offer collision (glare),
// `negotiationneeded`, the tracks in a description, ICE candidates and the connection state. It
// has no network: a description carries the list of the tracks of its sender as JSON.
import type {
  CandidateInit,
  DescriptionInit,
  MediaStreamLike,
  MediaTrackLike,
  PeerConnectionConfig,
  PeerConnectionEvents,
  PeerConnectionLike,
  SenderLike,
} from '../src/index.ts'

let next = 0
const uid = (prefix: string) => `${prefix}${++next}`

export class FakeTrack implements MediaTrackLike {
  readonly id = uid('track-')
  enabled = true
  constructor(readonly kind: 'audio' | 'video') {}
}

export class FakeStream implements MediaStreamLike {
  readonly id = uid('stream-')
}

class FakeSender implements SenderLike {
  constructor(
    public track: MediaTrackLike | null,
    readonly stream: MediaStreamLike,
  ) {}
  async replaceTrack(track: MediaTrackLike | null): Promise<void> {
    this.track = track
  }
}

interface SdpTrack {
  stream: string
  sender: string
  kind: string
}

type Listeners = {
  [K in keyof PeerConnectionEvents]: Set<(event: PeerConnectionEvents[K]) => void>
}

class InvalidStateError extends Error {
  override name = 'InvalidStateError'
}

/** A model of one peer connection. */
export class FakePeerConnection implements PeerConnectionLike {
  signalingState: 'stable' | 'have-local-offer' | 'have-remote-offer' | 'closed' = 'stable'
  connectionState: 'new' | 'connecting' | 'connected' | 'disconnected' | 'failed' | 'closed' = 'new'
  localDescription: { type: string; sdp: string } | null = null
  remoteDescription: { type: string; sdp: string } | null = null
  /** Each description that this side set, local and remote, in order. */
  readonly log: string[] = []
  readonly senders = new Set<FakeSender>()
  readonly channels: string[] = []
  readonly candidates: (CandidateInit | undefined)[] = []
  restarts = 0
  #listeners: Listeners = {
    negotiationneeded: new Set(),
    icecandidate: new Set(),
    track: new Set(),
    connectionstatechange: new Set(),
  }
  #needed = false
  #iceGeneration = 0
  /** The remote senders that gave a `track` event, by sender id. */
  #remoteSenders = new Set<string>()

  constructor(readonly config: PeerConnectionConfig) {}

  addEventListener<K extends keyof PeerConnectionEvents>(
    type: K,
    listener: (event: PeerConnectionEvents[K]) => void,
  ): void {
    this.#listeners[type].add(listener)
  }

  #fire<K extends keyof PeerConnectionEvents>(type: K, event: PeerConnectionEvents[K]): void {
    for (const listener of [...this.#listeners[type]]) listener(event)
  }

  #setConnection(state: FakePeerConnection['connectionState']): void {
    if (this.connectionState === state) return
    this.connectionState = state
    this.#fire('connectionstatechange', {})
  }

  /** Fires `negotiationneeded` in a later task, when the state is stable. */
  #negotiationNeeded(): void {
    this.#needed = true
    queueMicrotask(() => {
      if (!this.#needed || this.signalingState !== 'stable') return
      this.#needed = false
      this.#fire('negotiationneeded', {})
    })
  }

  #sdp(type: string): string {
    const tracks: SdpTrack[] = [...this.senders]
      .filter(sender => sender.track !== null)
      .map(sender => ({
        stream: sender.stream.id,
        sender: `${this.id}:${sender.stream.id}`,
        kind: sender.track?.kind ?? '',
      }))
    return JSON.stringify({ type, tracks, channels: this.channels, ice: this.#iceGeneration })
  }

  readonly id = uid('pc-')

  async setLocalDescription(description?: DescriptionInit): Promise<void> {
    await Promise.resolve()
    if (this.signalingState === 'closed') throw new InvalidStateError('closed')
    if (description?.type === 'rollback') {
      this.signalingState = 'stable'
      this.localDescription = null
      return
    }
    if (this.signalingState === 'stable') {
      this.localDescription = { type: 'offer', sdp: this.#sdp('offer') }
      this.signalingState = 'have-local-offer'
    } else if (this.signalingState === 'have-remote-offer') {
      this.localDescription = { type: 'answer', sdp: this.#sdp('answer') }
      this.signalingState = 'stable'
      this.#gather()
    } else {
      throw new InvalidStateError(`setLocalDescription in ${this.signalingState}`)
    }
    this.log.push(`local ${this.localDescription.type}`)
    if (this.connectionState === 'new') this.#setConnection('connecting')
    if (this.signalingState === 'stable' && this.#needed) this.#negotiationNeeded()
  }

  async setRemoteDescription(description: DescriptionInit): Promise<void> {
    await Promise.resolve()
    if (this.signalingState === 'closed') throw new InvalidStateError('closed')
    const sdp = description.sdp ?? ''
    if (description.type === 'offer') {
      if (this.signalingState === 'have-local-offer') {
        // The implicit rollback of the spec: the local offer goes, and the remote one wins.
        this.log.push('rollback')
        this.localDescription = null
      } else if (this.signalingState !== 'stable') {
        throw new InvalidStateError(`offer in ${this.signalingState}`)
      }
      this.signalingState = 'have-remote-offer'
    } else if (description.type === 'answer') {
      if (this.signalingState !== 'have-local-offer')
        throw new InvalidStateError(`answer in ${this.signalingState}`)
      this.signalingState = 'stable'
      this.#gather()
    } else {
      throw new InvalidStateError(`remote ${description.type}`)
    }
    this.remoteDescription = { type: description.type, sdp }
    this.log.push(`remote ${description.type}`)
    if (this.connectionState === 'new') this.#setConnection('connecting')
    const parsed = JSON.parse(sdp) as { tracks: SdpTrack[] }
    for (const track of parsed.tracks) {
      if (this.#remoteSenders.has(track.sender)) continue
      this.#remoteSenders.add(track.sender)
      const kind = track.kind === 'audio' ? 'audio' : 'video'
      this.#fire('track', { track: new FakeTrack(kind), streams: [{ id: track.stream }] })
    }
    if (this.signalingState === 'stable' && this.#needed) this.#negotiationNeeded()
  }

  /**
   * At the end of an exchange, the side gives one candidate and then the end of candidates, in a
   * later task: a browser gathers candidates after `setLocalDescription` resolves.
   */
  #gather(): void {
    setImmediate(() => {
      if (this.signalingState === 'closed') return
      const candidate: CandidateInit = {
        candidate: `candidate:${this.id}:${this.#iceGeneration}`,
        sdpMid: '0',
        sdpMLineIndex: 0,
      }
      this.#fire('icecandidate', { candidate: { toJSON: () => candidate } })
      this.#fire('icecandidate', { candidate: null })
    })
  }

  async addIceCandidate(candidate?: CandidateInit): Promise<void> {
    await Promise.resolve()
    if (this.remoteDescription === null)
      throw new InvalidStateError('a candidate before the remote description')
    this.candidates.push(candidate)
    if (candidate !== undefined && this.signalingState === 'stable')
      this.#setConnection('connected')
  }

  addTrack(track: MediaTrackLike, ...streams: MediaStreamLike[]): SenderLike {
    const stream = streams[0] ?? new FakeStream()
    const sender = new FakeSender(track, stream)
    this.senders.add(sender)
    this.#negotiationNeeded()
    return sender
  }

  removeTrack(sender: SenderLike): void {
    for (const own of this.senders) if (own === sender) this.senders.delete(own)
    this.#negotiationNeeded()
  }

  createDataChannel(label: string): unknown {
    this.channels.push(label)
    if (this.channels.length === 1) this.#negotiationNeeded()
    return { label }
  }

  restartIce(): void {
    this.restarts++
    this.#iceGeneration++
    this.#negotiationNeeded()
  }

  close(): void {
    this.signalingState = 'closed'
    this.connectionState = 'closed'
  }

  /** Test control: the ICE connection fails, as when the network between the peers breaks. */
  fail(): void {
    this.#setConnection('failed')
  }

  /** Test control: the ICE connection is lost for a short time. */
  disconnect(): void {
    this.#setConnection('disconnected')
  }
}

/** A factory that keeps each peer connection that it makes. */
export function fakeFactory() {
  const made: FakePeerConnection[] = []
  const create = (config: PeerConnectionConfig) => {
    const pc = new FakePeerConnection(config)
    made.push(pc)
    return pc
  }
  return { made, create }
}
