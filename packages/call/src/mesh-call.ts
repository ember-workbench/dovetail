// `meshCall`: a call in a room of a Dovetail connection, with the mesh transport, the signals of
// the connection and the roster of a presence room.
import type { Connection, PresenceRoom } from '@dovetail-ts/core'
import { Call } from './call'
import { MeshTransport } from './mesh'
import type { MeshTransportOptions } from './mesh'
import { presenceRoster } from './roster'
import { connectionSignaling } from './signaling'

export interface MeshCallOptions extends Pick<
  MeshTransportOptions,
  'maxPeers' | 'leaveGrace' | 'createPeerConnection' | 'createStream' | 'clock' | 'onError'
> {
  connection: Connection
  /** The presence of the room. It joins the room, and carries the roster of the call. */
  presence: PresenceRoom
  room: string
  /** The id of the call. Default: the room. */
  call?: string
  /** The peer id of this client. Default: a random UUID. */
  peer?: string
  /** The ICE servers. Default: the ICE servers of the welcome (`connection.iceServers`). */
  iceServers?: MeshTransportOptions['iceServers']
}

/**
 * Makes a call with one peer connection to each other peer of the room. Call `join()` to start
 * it. `leave()` stops the signals and removes the call fields from the presence.
 */
export function meshCall(options: MeshCallOptions): Call {
  const { connection, presence, room } = options
  const call = options.call ?? room
  const peer = options.peer ?? crypto.randomUUID()
  const signaling = connectionSignaling(connection, room, {
    ...(options.clock ? { clock: options.clock } : {}),
  })
  const roster = presenceRoster(presence, { call, peer })
  const transport = new MeshTransport({
    signaling,
    roster,
    call,
    peer,
    iceServers: options.iceServers ?? (() => connection.iceServers),
    ...(options.maxPeers === undefined ? {} : { maxPeers: options.maxPeers }),
    ...(options.leaveGrace === undefined ? {} : { leaveGrace: options.leaveGrace }),
    ...(options.createPeerConnection ? { createPeerConnection: options.createPeerConnection } : {}),
    ...(options.createStream ? { createStream: options.createStream } : {}),
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.onError ? { onError: options.onError } : {}),
  })
  return new Call({
    transport,
    onLeave: () => {
      roster.destroy()
      signaling.destroy()
    },
  })
}
