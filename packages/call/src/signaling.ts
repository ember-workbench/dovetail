// The signal path of a call on a Dovetail `Connection` (the `signal` frame, ADR 0033).
import { ConnectionState } from '@dovetail-ts/core'
import type { Connection, Timers } from '@dovetail-ts/core'
import type { JsonObject } from '@dovetail-ts/protocol'
import type { Signaling } from './types'

export interface ConnectionSignalingOptions {
  /** The time in ms before a signal that got `rate-limited` goes again. Default 1000. */
  retryAfter?: number
  /** The timers. The default is the global scope. */
  clock?: Timers
}

/** The text of `unavailable` when the server speaks protocol version 1. */
export const CALLS_UNAVAILABLE = 'calls are not available on this server'

/**
 * The signals of one room on a connection. It is ready when the connection is open with
 * protocol version 2 and the room is joined. A signal that the server refuses with
 * `rate-limited` goes again after `retryAfter`, once. The room must be joined by other code (a
 * `PresenceRoom`, for example).
 */
export function connectionSignaling(
  connection: Connection,
  room: string,
  options: ConnectionSignalingOptions = {},
): Signaling & { destroy(): void } {
  const clock: Timers = options.clock ?? globalThis
  const changes = new Set<() => void>()
  const listeners = new Set<(from: string, data: JsonObject) => void>()
  /** The signals in flight that can go again, by request id. */
  const sent = new Map<string, { to: string; data: JsonObject; retried: boolean }>()
  const timers = new Set<unknown>()
  let joined = false
  const changed = () => {
    for (const listener of [...changes]) listener()
  }
  const send = (to: string, data: JsonObject, retried: boolean) => {
    const id = connection.signal(room, to, data)
    sent.set(id, { to, data, retried })
    // Keep the last 256 signals only. A refusal comes soon after its signal.
    if (sent.size > 256) sent.delete(sent.keys().next().value ?? '')
  }
  const stops = [
    connection.onJoin(room, () => {
      joined = true
      changed()
    }),
    connection.onStateChange(state => {
      if (state !== ConnectionState.Open) joined = false
      changed()
    }),
    connection.onMessage('signal', message => {
      if (message.room !== room || message.from === undefined) return
      for (const listener of [...listeners]) listener(message.from, message.data)
    }),
    connection.onMessage('error', message => {
      const entry = message.ref === undefined ? undefined : sent.get(message.ref)
      if (!entry || message.ref === undefined) return
      sent.delete(message.ref)
      if (message.code !== 'rate-limited' || entry.retried) return
      const timer = clock.setTimeout(() => {
        timers.delete(timer)
        if (connection.canSignal && joined) send(entry.to, entry.data, true)
      }, options.retryAfter ?? 1000)
      timers.add(timer)
    }),
  ]
  // The room can be joined already.
  joined = connection.rooms.includes(room) && connection.isOpen
  return {
    get ready() {
      return joined && connection.canSignal
    },
    get unavailable() {
      return connection.isOpen && !connection.canSignal ? CALLS_UNAVAILABLE : undefined
    },
    send: (to, data) => send(to, data, false),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    onChange(listener) {
      changes.add(listener)
      return () => changes.delete(listener)
    },
    destroy() {
      for (const stop of stops) stop()
      for (const timer of timers) clock.clearTimeout(timer)
      timers.clear()
      listeners.clear()
      changes.clear()
    },
  }
}
