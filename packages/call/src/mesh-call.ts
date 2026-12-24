// `meshCall`: a call in a room of a Dovetail connection, with the mesh transport, the signals of
// the connection and the roster of a presence room.
import type { Connection, PresenceRoom } from '@dovetail-ts/core'
import { Call } from './call'
import { ChannelPresence, connectionAwareness } from './channel-presence'
import { MeshTransport } from './mesh'
import type { MeshTransportOptions } from './mesh'
import { presenceRoster } from './roster'
import type { PresenceRosterOptions } from './roster'
import { connectionSignaling } from './signaling'
import type { Roster } from './types'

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
  /**
   * Sends the presence of the room also on the data channel of each link, for a lower delay
   * (WI-C4). The server path stays, and the server stays the authority of the user id. Do not
   * turn it on in a room where the server changes awareness states (`authorizeAwareness`): a
   * channel state does not pass that hook. Default: off.
   */
  channelPresence?: boolean
}

/** The optional options of the transport that the caller gave. */
function optionalTransportOptions(options: MeshCallOptions): Partial<MeshTransportOptions> {
  return {
    ...(options.maxPeers === undefined ? {} : { maxPeers: options.maxPeers }),
    ...(options.leaveGrace === undefined ? {} : { leaveGrace: options.leaveGrace }),
    ...(options.createPeerConnection ? { createPeerConnection: options.createPeerConnection } : {}),
    ...(options.createStream ? { createStream: options.createStream } : {}),
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.onError ? { onError: options.onError } : {}),
  }
}

/**
 * The roster of `presence`, which starts at the first `subscribe`: the transport subscribes when
 * it joins. Before that, this client does not get signals. A peer that saw it in the roster would
 * send its first offer too early, and the two would never connect.
 */
function rosterAtJoin(presence: PresenceRoom, options: PresenceRosterOptions) {
  let roster: ReturnType<typeof presenceRoster> | undefined
  return {
    get entries() {
      return roster?.entries ?? []
    },
    subscribe(listener) {
      roster ??= presenceRoster(presence, options)
      return roster.subscribe(listener)
    },
    destroy: () => roster?.destroy(),
  } satisfies Roster & { destroy(): void }
}

/**
 * Makes a call with one peer connection to each other peer of the room. Call `join()` to start
 * it: the other people see this client in the call only after that. `leave()` stops the signals and removes the call fields from the presence.
 */
export function meshCall(options: MeshCallOptions): Call {
  const { connection, presence, room } = options
  const call = options.call ?? room
  const peer = options.peer ?? crypto.randomUUID()
  const signaling = connectionSignaling(connection, room, {
    ...(options.clock ? { clock: options.clock } : {}),
  })
  const roster = rosterAtJoin(presence, { call, peer })
  const transport = new MeshTransport({
    signaling,
    roster,
    call,
    peer,
    iceServers: options.iceServers ?? (() => connection.iceServers),
    ...optionalTransportOptions(options),
  })
  const channel = options.channelPresence
    ? new ChannelPresence({
        awareness: presence.awareness,
        server: connectionAwareness(connection, room),
        transport,
      })
    : undefined
  return new Call({
    transport,
    ...(channel ? { channelPresence: channel } : {}),
    onLeave: () => {
      channel?.destroy()
      roster.destroy()
      signaling.destroy()
    },
  })
}
