// The Switchyard binding: the statechart of a Dovetail connection (`ConnectionMachine`) for the
// Switchyard tools. `connection.machine` is a Switchyard `Machine`, so `<SwitchyardDebug>`,
// `mountDiagram` and `connectInspector` take it as it is. This entry adds a log of the
// transitions and a plain read of the connection, for an inspector panel.
import type { Connection } from '@dovetail-ts/core'

/** One transition of the connection statechart. */
export interface ConnectionTransition {
  /** The event that caused the transition, for example `dropped` or `retry`. */
  event: string
  from: string
  to: string
  /** The time of the transition, from the `now` option. */
  at: number
}

/** The state of a connection, as plain data. */
export interface ConnectionSnapshot {
  state: string
  /** The number of failed attempts since the last open. */
  attempt: number
  isOnline: boolean
  session: string | undefined
  version: number | undefined
  user: { id: string } | undefined
  error: { code: string; message: string } | undefined
  /** The rooms that the connection joins, also after a reconnect. */
  rooms: string[]
}

/** Reads the state of `connection` as plain data. */
export function readConnection(connection: Connection): ConnectionSnapshot {
  return {
    state: connection.state.value,
    attempt: connection.attempt,
    isOnline: connection.isOnline,
    session: connection.session,
    version: connection.version,
    user: connection.user,
    error: connection.error,
    rooms: connection.rooms,
  }
}

export interface TransitionLogOptions {
  /** The number of entries to keep. The oldest entry goes first. Default 100. */
  limit?: number
  /** The clock of the entries. Default `Date.now`. */
  now?: () => number
}

export interface TransitionLog {
  /** The transitions, oldest first. Each change makes a new array. */
  readonly entries: readonly ConnectionTransition[]
  /** Calls `listener` after each new entry. Returns a function that stops it. */
  subscribe(listener: () => void): () => void
  /** Stops the log. The entries stay. */
  stop(): void
}

/** Records each transition of the statechart of `connection` from now on. */
export function transitionLog(
  connection: Connection,
  options: TransitionLogOptions = {},
): TransitionLog {
  const { limit = 100, now = Date.now } = options
  const listeners = new Set<() => void>()
  let entries: readonly ConnectionTransition[] = []
  // A transition of the root (for example `close`) has no source, so the log keeps the state.
  let state = connection.state.value
  const stop = connection.machine.inspect(event => {
    if (event.type !== '@xstate.microstep') return
    const added: ConnectionTransition[] = []
    for (const { targets } of event.transitions) {
      for (const to of targets) {
        added.push({ event: event.event.type, from: state, to, at: now() })
        state = to
      }
    }
    if (added.length === 0) return
    // `slice(-0)` would keep each entry.
    entries = limit > 0 ? [...entries, ...added].slice(-limit) : []
    for (const listener of [...listeners]) listener()
  })
  return {
    get entries() {
      return entries
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    stop,
  }
}
