// Connects the `awareness` messages of one room to a DocAwareness (ADR 0015). A room has one
// awareness: the awareness of its doc session, or the awareness of a presence room.
import type { DocAwareness } from '@dovetail-ts/crdt'
import type { Timers } from './backoff'
import type { Connection } from './connection'

export interface AwarenessLinkOptions {
  /** The timers of the renewal. The default is the global scope. */
  clock?: Timers
  /**
   * The time in ms between two sends of the local state. The server removes a state that it
   * does not get again in its awareness timeout (30 s). Default 15 000.
   */
  renewEvery?: number
}

/**
 * Sends the local state of `awareness` to `room` and applies the remote states of the room.
 * The remote ids are the session ids of the protocol. Returns a function that stops it.
 *
 * - After each join, it sends the local state, because the server sends no states at a join.
 * - When a client that it does not know sends a state, it sends the local state again, so the
 *   new client gets it.
 * - It sends the local state again before the awareness timeout of the server.
 * - When the connection drops, or the server removes this client from the room, it removes the
 *   remote states. The clients send them again.
 */
export function linkAwareness(
  connection: Connection,
  room: string,
  awareness: DocAwareness,
  options: AwarenessLinkOptions = {},
): () => void {
  const clock: Timers = options.clock ?? globalThis
  const renewEvery = options.renewEvery ?? 15_000
  let live = false
  let timer: unknown

  const send = () => {
    clock.clearTimeout(timer)
    if (!live) return
    const state = awareness.getLocalState()
    try {
      connection.send({ type: 'awareness', room, state })
    } catch {
      // The connection closed. The next join sends the state.
      return
    }
    if (state !== null) timer = clock.setTimeout(send, renewEvery)
  }

  const dropRemote = () => {
    for (const id of awareness.getStates().keys()) {
      if (id !== awareness.clientId) awareness.applyRemoteState(id, null)
    }
  }

  const drop = () => {
    live = false
    clock.clearTimeout(timer)
    dropRemote()
  }

  const stops = [
    connection.onJoin(room, () => {
      live = true
      send()
    }),
    connection.onStateChange(() => {
      if (!connection.isOpen) drop()
    }),
    connection.onRefusal(room, drop),
    awareness.onChange(change => {
      if (change.local) send()
    }),
    connection.onMessage('awareness', message => {
      const id = message.clientId
      if (message.room !== room || id === undefined || id === connection.session) return
      const known = awareness.getStates().has(id)
      awareness.applyRemoteState(id, message.state)
      if (!known && message.state !== null) send()
    }),
  ]

  return () => {
    clock.clearTimeout(timer)
    // The room can stay joined for another holder, so tell the others that this state is gone.
    if (live) {
      try {
        connection.send({ type: 'awareness', room, state: null })
      } catch {
        // The connection closed. The server removed the state.
      }
    }
    live = false
    for (const stop of stops) stop()
    dropRemote()
  }
}
