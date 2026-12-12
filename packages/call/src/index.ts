// @dovetail-ts/call: the call core of Dovetail (ADR 0033). No UI and no media server: peer
// connections with perfect negotiation, the call statechart, the tracks and the mesh transport.
export { Call, CallMachine, CallState } from './call'
export { ChannelPresence, connectionAwareness } from './channel-presence'
export type {
  AwarenessLike,
  ChannelPresenceOptions,
  ChannelSource,
  ServerAwarenessSource,
} from './channel-presence'
export type { CallOptions } from './call'
export { MeshTransport } from './mesh'
export type { CallPeer, CallTransport, MeshTransportOptions, TransportState } from './mesh'
export { meshCall } from './mesh-call'
export type { MeshCallOptions } from './mesh-call'
export { PeerLink, readLinkMessage } from './peer-link'
export type { LinkMessage, LinkState, PeerLinkOptions, RemoteTrack } from './peer-link'
export { presenceRoster } from './roster'
export type { PresenceRosterOptions } from './roster'
export { CALLS_UNAVAILABLE, connectionSignaling } from './signaling'
export type { ConnectionSignalingOptions } from './signaling'
export { TRACK_KINDS } from './types'
export type {
  CandidateInit,
  CandidateLike,
  DataChannelEvents,
  DataChannelLike,
  DescriptionInit,
  IceServerConfig,
  MediaStreamLike,
  MediaTrackLike,
  PeerConnectionConfig,
  PeerConnectionEvents,
  PeerConnectionFactory,
  PeerConnectionLike,
  Roster,
  RosterEntry,
  SenderLike,
  Signaling,
  StreamFactory,
  TrackKind,
} from './types'
