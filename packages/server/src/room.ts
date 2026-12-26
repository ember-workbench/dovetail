// One room on one server: its members, the log of its store feed and its awareness states.
import type { JsonObject, ServerMessage, StoreOp } from '@dovetail-ts/protocol'
import type { ServerLimits, User } from './options'
import type { Session } from './session'

export class Room<U extends User> {
  /**
   * The end of each cursor: empty, or a dot and the id of the server when it has a bus. Thus a
   * server replays only after its own cursors.
   */
  constructor(readonly tag: string) {}

  members = new Set<Session<U>>()
  /** The members by session id, for the target of a signal. */
  bySession = new Map<string, Session<U>>()
  /** The seq of the last op. 0 until the first op. */
  seq = 0
  /** The seq before the first op. It comes from the clock, so it is above each earlier seq. */
  base = 0
  /** The seq of the last op that the log dropped. A join can replay only after it. */
  floor = 0
  log: { seq: number; op: StoreOp; bytes: number }[] = []
  bytes = 0
  idle: unknown
  awareness = new Map<Session<U>, { state: JsonObject; timer: unknown }>()
  /** The timer of each awareness state of a client of another server. */
  remote = new Map<string, unknown>()

  get cursor(): string {
    return this.cursorAt(this.seq)
  }

  cursorAt(seq: number): string {
    return `c${seq}${this.tag}`
  }

  /** The seq of a cursor of this room, or null when the cursor is not one of this server. */
  seqOf(cursor: string): number | null {
    const match = /^c(\d+)(\.[a-z0-9]+)?$/.exec(cursor)
    return match && (match[2] ?? '') === this.tag ? Number(match[1]) : null
  }

  /** True when the log has each op after the cursor `since`. */
  canReplay(since: string): boolean {
    const after = this.seqOf(since)
    if (after === null || after > this.seq) return false
    return after >= this.floor || (after === 0 && this.floor === this.base)
  }

  /**
   * Adds ops to the log, and drops the oldest ones over the limits. `start` is the seq of a new
   * room.
   */
  append(
    ops: StoreOp[],
    start: number,
    limits: Pick<ServerLimits, 'feedHistory' | 'feedHistoryBytes'>,
  ): void {
    if (this.seq === 0) this.seq = this.base = this.floor = start
    for (const op of ops) {
      const bytes = JSON.stringify(op).length
      this.log.push({ seq: ++this.seq, op, bytes })
      this.bytes += bytes
    }
    while (
      this.log.length > limits.feedHistory ||
      (this.log.length > 0 && this.bytes > limits.feedHistoryBytes)
    ) {
      const dropped = this.log.shift()
      this.floor = dropped?.seq ?? this.floor
      this.bytes -= dropped?.bytes ?? 0
    }
  }

  /** The feed messages after the cursor `since`, each with at most `maxOps` ops. */
  *replay(name: string, since: string, maxOps: number): Generator<ServerMessage> {
    const after = this.seqOf(since) ?? this.seq
    const entries = this.log.filter(entry => entry.seq > after)
    for (let i = 0; i < entries.length; i += maxOps) {
      const chunk = entries.slice(i, i + maxOps)
      yield {
        type: 'feed',
        room: name,
        cursor: this.cursorAt(chunk.at(-1)?.seq ?? this.seq),
        ops: chunk.map(entry => entry.op),
      }
    }
  }
}
