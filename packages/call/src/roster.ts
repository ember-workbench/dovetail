// The peers of a call from the presence of a room: each peer puts `{ call: { id, peer } }` in its
// awareness state, and finds the other peers of the same call there (ADR 0033).
import type { PresencePeer, PresenceRoom } from '@dovetail-ts/core'
import type { Roster, RosterEntry } from './types'

export interface PresenceRosterOptions {
  /** The id of the call. Only the peers of this call are in the roster. */
  call: string
  /** The peer id of this client. */
  peer: string
}

/** The call fields of one presence peer, or undefined when it is not in the call. */
function entryOf(peer: PresencePeer, call: string): RosterEntry | undefined {
  const field = peer.extra['call']
  if (typeof field !== 'object' || field === null || Array.isArray(field)) return undefined
  const id = field['id']
  const peerId = field['peer']
  if (id !== call || typeof peerId !== 'string' || peerId === '') return undefined
  return { session: peer.clientId, peer: peerId }
}

const same = (a: readonly RosterEntry[], b: readonly RosterEntry[]) =>
  a.length === b.length &&
  a.every((entry, i) => entry.session === b[i]?.session && entry.peer === b[i]?.peer)

/**
 * A roster on a `PresenceRoom`. It puts the call fields in the local presence at once, and
 * removes them at `destroy()`. A peer id that two sessions show (a reconnect) keeps the newest
 * session.
 */
export function presenceRoster(
  presence: PresenceRoom,
  options: PresenceRosterOptions,
): Roster & { destroy(): void } {
  const listeners = new Set<() => void>()
  let entries: RosterEntry[] = []
  const read = () => {
    const byPeer = new Map<string, RosterEntry>()
    for (const peer of presence.state.peers) {
      const entry = entryOf(peer, options.call)
      if (entry && entry.peer !== options.peer) byPeer.set(entry.peer, entry)
    }
    const next = [...byPeer.values()].sort((a, b) =>
      a.peer < b.peer ? -1 : a.peer > b.peer ? 1 : 0,
    )
    if (same(next, entries)) return
    entries = next
    for (const listener of [...listeners]) listener()
  }
  const stop = presence.subscribe(read)
  presence.set({ call: { id: options.call, peer: options.peer } })
  read()
  return {
    get entries() {
      return entries
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    destroy() {
      stop()
      listeners.clear()
      presence.set({ call: null })
    },
  }
}
