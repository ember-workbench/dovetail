// The parts of the WebRTC API that the call core uses. The browser objects (`RTCPeerConnection`,
// `MediaStreamTrack`, `MediaStream`) fit these types, and the tests give small fakes.
import type { JsonObject } from '@dovetail-ts/protocol'

/** The kinds of track of a call. A screen is a video track of its own kind. */
export type TrackKind = 'audio' | 'video' | 'screen'

/** The kinds, in a fixed order. */
export const TRACK_KINDS: readonly TrackKind[] = Object.freeze(['audio', 'video', 'screen'])

/** A media track. `MediaStreamTrack` fits. */
export interface MediaTrackLike {
  readonly id: string
  readonly kind: string
  enabled: boolean
}

/** A media stream. `MediaStream` fits. Only its id goes to the other peer. */
export interface MediaStreamLike {
  readonly id: string
}

/** The sender of one local track. `RTCRtpSender` fits. */
export interface SenderLike {
  replaceTrack(track: MediaTrackLike | null): Promise<void>
}

/** A session description. */
export interface DescriptionInit {
  type: 'offer' | 'answer' | 'pranswer' | 'rollback'
  sdp?: string
}

/** An ICE candidate, as `RTCIceCandidate.toJSON()` gives it. */
export interface CandidateInit {
  candidate?: string
  sdpMid?: string | null
  sdpMLineIndex?: number | null
  usernameFragment?: string | null
}

/** An ICE candidate of an `icecandidate` event. `RTCIceCandidate` fits. */
export interface CandidateLike {
  toJSON(): CandidateInit
}

/** The events of a peer connection that the core uses. */
export interface PeerConnectionEvents {
  negotiationneeded: object
  icecandidate: { readonly candidate: CandidateLike | null }
  track: { readonly track: MediaTrackLike; readonly streams: readonly MediaStreamLike[] }
  connectionstatechange: object
}

/** The events of a data channel that the core uses. */
export interface DataChannelEvents {
  open: object
  close: object
  message: { readonly data: unknown }
}

/** A data channel. `RTCDataChannel` fits. */
export interface DataChannelLike {
  readonly readyState: string
  send(data: string): void
  close(): void
  addEventListener<K extends keyof DataChannelEvents>(
    type: K,
    listener: (event: DataChannelEvents[K]) => void,
  ): void
}

/** A STUN or TURN server. `RTCIceServer` fits. */
export interface IceServerConfig {
  urls: string | string[]
  username?: string
  credential?: string
}

/** The configuration of a new peer connection. */
export interface PeerConnectionConfig {
  iceServers: IceServerConfig[]
}

/** One peer connection. `RTCPeerConnection` fits. */
export interface PeerConnectionLike {
  readonly signalingState: string
  readonly connectionState: string
  readonly localDescription: { readonly type: string; readonly sdp: string } | null
  readonly remoteDescription: { readonly type: string; readonly sdp: string } | null
  setLocalDescription(description?: DescriptionInit): Promise<void>
  setRemoteDescription(description: DescriptionInit): Promise<void>
  addIceCandidate(candidate?: CandidateInit): Promise<void>
  addTrack(track: MediaTrackLike, ...streams: MediaStreamLike[]): SenderLike
  removeTrack(sender: SenderLike): void
  createDataChannel(label: string, init?: { negotiated?: boolean; id?: number }): DataChannelLike
  restartIce(): void
  close(): void
  addEventListener<K extends keyof PeerConnectionEvents>(
    type: K,
    listener: (event: PeerConnectionEvents[K]) => void,
  ): void
}

/** Makes a peer connection. The default makes an `RTCPeerConnection`. */
export type PeerConnectionFactory = (config: PeerConnectionConfig) => PeerConnectionLike

/** Makes an empty media stream for one kind of local track. The default is `new MediaStream()`. */
export type StreamFactory = () => MediaStreamLike

/** The path of the signals of a call: one message to one session. */
export interface Signaling {
  /** True when a signal can go now. */
  readonly ready: boolean
  /** Set when the server cannot carry signals (protocol version 1). The call cannot start. */
  readonly unavailable: string | undefined
  /** Sends `data` to the session `to`. */
  send(to: string, data: JsonObject): void
  /** Calls `listener` for each signal that comes. Returns a function that stops it. */
  subscribe(listener: (from: string, data: JsonObject) => void): () => void
  /** Calls `listener` when `ready` or `unavailable` changes. Returns a function that stops it. */
  onChange(listener: () => void): () => void
}

/** One other peer of a call. */
export interface RosterEntry {
  /** The session of the peer: the address of its signals. It changes at each reconnect. */
  session: string
  /** The id of the peer in the call. It stays the same across reconnects. */
  peer: string
}

/** The other peers of a call. */
export interface Roster {
  readonly entries: readonly RosterEntry[]
  /** Calls `listener` at each change of `entries`. Returns a function that stops it. */
  subscribe(listener: () => void): () => void
}
