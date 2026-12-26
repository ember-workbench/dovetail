// One peer connection to one other peer, with the "perfect negotiation" pattern of the WebRTC
// spec: each side makes an offer when it needs one, and on a collision (both sides offer at the
// same time, "glare") the polite peer rolls back and takes the offer of the other peer. The
// impolite peer ignores the offer of the other peer. The peer with the lower peer id is polite
// (ADR 0033). The polite peer never makes the first offer, because Chrome cannot answer after the
// rollback of a first offer with a data channel.
import type { JsonObject, JsonValue } from '@dovetail-ts/protocol'
import type {
  CandidateInit,
  DataChannelLike,
  DescriptionInit,
  MediaStreamLike,
  MediaTrackLike,
  PeerConnectionLike,
  SenderLike,
  TrackKind,
} from './types'
import { TRACK_KINDS } from './types'

/** The state of a link: the `connectionState` of its peer connection. */
export type LinkState = 'new' | 'connecting' | 'connected' | 'disconnected' | 'failed' | 'closed'

/** A track of the other peer. */
export interface RemoteTrack {
  /** The peer id of the other peer. */
  peer: string
  kind: TrackKind
  track: MediaTrackLike
}

/** The negotiation part of a signal between two links. */
export interface LinkMessage {
  description?: DescriptionInit
  /** An ICE candidate, or null at the end of the candidates. */
  candidate?: CandidateInit | null
  /** The kind of each local stream of the sender, by stream id. */
  media?: Record<string, TrackKind>
}

export interface PeerLinkOptions {
  /** The peer id of this side. */
  self: string
  /** The peer id of the other side. */
  remote: string
  connection: PeerConnectionLike
  /** Sends a negotiation message to the other side. */
  send(message: JsonObject): void
  /** Called at each change of the state or of the remote tracks. */
  onChange(): void
  /** Gets each error of the negotiation. Default: `console.error`. */
  onError?(error: unknown): void
}

const STATES: readonly string[] = [
  'new',
  'connecting',
  'connected',
  'disconnected',
  'failed',
  'closed',
]

const isKind = (value: unknown): value is TrackKind =>
  typeof value === 'string' && (TRACK_KINDS as readonly string[]).includes(value)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const readDescription = (value: unknown): LinkMessage['description'] => {
  if (!isRecord(value)) return undefined
  const { type, sdp } = value
  if ((type === 'offer' || type === 'answer') && typeof sdp === 'string') return { type, sdp }
  return undefined
}

const readCandidate = (value: unknown): LinkMessage['candidate'] => {
  if (value === null) return null
  if (!isRecord(value) || typeof value['candidate'] !== 'string') return undefined
  const { sdpMid, sdpMLineIndex, usernameFragment } = value
  return {
    candidate: value['candidate'],
    sdpMid: typeof sdpMid === 'string' ? sdpMid : null,
    sdpMLineIndex: typeof sdpMLineIndex === 'number' ? sdpMLineIndex : null,
    ...(typeof usernameFragment === 'string' ? { usernameFragment } : {}),
  }
}

const readMedia = (value: unknown): Record<string, TrackKind> | undefined => {
  if (!isRecord(value)) return undefined
  const media: Record<string, TrackKind> = {}
  for (const [stream, kind] of Object.entries(value)) if (isKind(kind)) media[stream] = kind
  return media
}

/** Reads a negotiation message from a peer. A peer is not trusted: a wrong field is dropped. */
export function readLinkMessage(data: JsonObject): LinkMessage {
  const message: LinkMessage = {}
  const description = readDescription(data['description'])
  if (description) message.description = description
  const candidate = readCandidate(data['candidate'])
  if (candidate !== undefined) message.candidate = candidate
  const media = readMedia(data['media'])
  if (media) message.media = media
  return message
}

const candidateJson = (candidate: CandidateInit): JsonObject => {
  const json: JsonObject = {}
  for (const [key, value] of Object.entries(candidate) as [string, JsonValue | undefined][])
    if (value !== undefined) json[key] = value
  return json
}

/** One local track on the link. */
interface Published {
  track: MediaTrackLike
  stream: MediaStreamLike
  sender: SenderLike
}

export class PeerLink {
  readonly self: string
  readonly remote: string
  /** True on the side that gives way in a collision of offers. */
  readonly polite: boolean
  readonly connection: PeerConnectionLike
  /**
   * The negotiated data channel of the link (`dovetail`, id 0). The presence of a room can go on
   * it (`ChannelPresence`, WI-C4).
   */
  readonly channel: DataChannelLike
  /** The number of offers of the other peer that this side ignored (impolite side, glare). */
  ignored = 0
  /** The number of ICE restarts of this side. */
  restarts = 0

  readonly #options: PeerLinkOptions
  #makingOffer = false
  #ignoreOffer = false
  #queue: Promise<void> = Promise.resolve()
  #closed = false
  readonly #published = new Map<TrackKind, Published>()
  /** The kind of each remote stream, from the `media` of the other peer. */
  #remoteMedia: Record<string, TrackKind> = {}
  /** The remote tracks with the id of their stream. */
  readonly #remote: { stream: string; track: MediaTrackLike }[] = []

  constructor(options: PeerLinkOptions) {
    this.#options = options
    this.self = options.self
    this.remote = options.remote
    this.polite = options.self < options.remote
    this.connection = options.connection
    const pc = options.connection
    pc.addEventListener('negotiationneeded', () => void this.#offer())
    pc.addEventListener('icecandidate', ({ candidate }) => {
      if (this.#closed) return
      this.#send({ candidate: candidate === null ? null : candidateJson(candidate.toJSON()) })
    })
    pc.addEventListener('track', ({ track, streams }) => {
      this.#remote.push({ stream: streams[0]?.id ?? '', track })
      options.onChange()
    })
    pc.addEventListener('connectionstatechange', () => {
      // A failed ICE connection gets a restart: a new offer with new ICE credentials.
      if (pc.connectionState === 'failed' && !this.#closed) {
        this.restarts++
        pc.restartIce()
      }
      options.onChange()
    })
    // A negotiated data channel needs no signal of its own, and makes both sides negotiate also
    // with no track. WI-C4 (presence on a channel) uses it.
    this.channel = pc.createDataChannel('dovetail', { negotiated: true, id: 0 })
    this.channel.addEventListener('open', () => options.onChange())
    this.channel.addEventListener('close', () => options.onChange())
  }

  /** The state of the peer connection. */
  get state(): LinkState {
    const state = this.#closed ? 'closed' : this.connection.connectionState
    return (STATES.includes(state) ? state : 'new') as LinkState
  }

  /** The tracks of the other peer, with their kind. A track of a stream with no kind is skipped. */
  get remoteTracks(): RemoteTrack[] {
    const tracks: RemoteTrack[] = []
    for (const { stream, track } of this.#remote) {
      const kind = this.#kindOf(stream) ?? (track.kind === 'audio' ? 'audio' : undefined)
      if (kind) tracks.push({ peer: this.remote, kind, track })
    }
    return tracks
  }

  /** The kind that the other peer gave to a stream. The peer also makes the stream id. */
  #kindOf(stream: string): TrackKind | undefined {
    return Object.hasOwn(this.#remoteMedia, stream) ? this.#remoteMedia[stream] : undefined
  }

  /** Sends a local track to the other peer. A second track of the same kind replaces the first. */
  publish(kind: TrackKind, track: MediaTrackLike, stream: MediaStreamLike): void {
    const old = this.#published.get(kind)
    if (old) {
      old.track = track
      void old.sender.replaceTrack(track).catch(error => this.#error(error))
      return
    }
    const sender = this.connection.addTrack(track, stream)
    this.#published.set(kind, { track, stream, sender })
  }

  /** Stops sending the local track of `kind`. */
  unpublish(kind: TrackKind): void {
    const old = this.#published.get(kind)
    if (!old) return
    this.#published.delete(kind)
    this.connection.removeTrack(old.sender)
  }

  /** Gives a negotiation message of the other peer to the link. The messages run in order. */
  receive(data: JsonObject): Promise<void> {
    const message = readLinkMessage(data)
    this.#queue = this.#queue.then(() => this.#receive(message)).catch(error => this.#error(error))
    return this.#queue
  }

  close(): void {
    if (this.#closed) return
    this.#closed = true
    this.connection.close()
    this.#options.onChange()
  }

  async #offer(): Promise<void> {
    if (this.#closed) return
    // Chrome cannot answer after it rolls back a first offer with a data channel ("Failed to
    // start SCTP transport"). So the polite side never makes the first offer: it waits for the
    // offer of the other side. Its answer has the data channel; its tracks get an offer after it.
    if (this.polite && this.connection.remoteDescription === null) return
    try {
      this.#makingOffer = true
      await this.connection.setLocalDescription()
      this.#sendDescription()
    } catch (error) {
      this.#error(error)
    } finally {
      this.#makingOffer = false
    }
  }

  async #receive(message: LinkMessage): Promise<void> {
    if (this.#closed) return
    if (message.media) {
      this.#remoteMedia = message.media
      this.#dropEndedStreams()
    }
    const { description } = message
    if (description) await this.#receiveDescription(description)
    else if (message.candidate !== undefined) await this.#receiveCandidate(message.candidate)
  }

  async #receiveDescription(description: DescriptionInit): Promise<void> {
    const { signalingState } = this.connection
    // The other side answers an offer that it got two times two times.
    if (description.type === 'answer' && signalingState !== 'have-local-offer') return
    const collision =
      description.type === 'offer' && (this.#makingOffer || signalingState !== 'stable')
    this.#ignoreOffer = !this.polite && collision
    if (this.#ignoreOffer) {
      this.ignored++
      return
    }
    const first = this.connection.remoteDescription === null
    // On the polite side, an offer in `have-local-offer` rolls back the local offer first.
    await this.connection.setRemoteDescription(description)
    if (description.type === 'offer') await this.#answer(first)
    this.#options.onChange()
  }

  /** Answers the offer that the connection has now. `first` is true for the first offer. */
  async #answer(first: boolean): Promise<void> {
    await this.connection.setLocalDescription()
    this.#sendDescription()
    // The first answer of the polite side: an offer of its own sends its tracks for sure.
    if (this.polite && first && this.#published.size > 0) void this.#offer()
  }

  async #receiveCandidate(candidate: CandidateInit | null): Promise<void> {
    try {
      await this.connection.addIceCandidate(candidate ?? undefined)
    } catch (error) {
      // The candidates of an offer that this side ignored fail. That is not an error.
      if (!this.#ignoreOffer) throw error
    }
  }

  /** Removes the remote tracks of a stream that the other peer no longer sends. */
  #dropEndedStreams(): void {
    const before = this.#remote.length
    for (let i = this.#remote.length - 1; i >= 0; i--) {
      const entry = this.#remote[i]
      if (entry && entry.stream !== '' && !this.#kindOf(entry.stream)) this.#remote.splice(i, 1)
    }
    if (this.#remote.length !== before) this.#options.onChange()
  }

  #sendDescription(): void {
    const local = this.connection.localDescription
    if (!local || this.#closed) return
    this.#send({ description: { type: local.type, sdp: local.sdp }, media: this.#media() })
  }

  #media(): JsonObject {
    const media: JsonObject = {}
    for (const [kind, { stream }] of this.#published) media[stream.id] = kind
    return media
  }

  #send(message: JsonObject): void {
    this.#options.send(message)
  }

  #error(error: unknown): void {
    ;(this.#options.onError ?? console.error)(error)
  }
}
