// The snapshots of the rooms: the state that a member gets when it joins with no cursor.
import type { StoreOp } from '@dovetail-ts/protocol'
import type { ServerLimits, SnapshotProvider, User } from './options'
import type { Session } from './session'

export class Snapshots<U extends User> {
  readonly #providers = new Set<SnapshotProvider<U>>()

  constructor(
    readonly limits: Pick<ServerLimits, 'maxOps'>,
    /** Gets each exception of a provider. */
    readonly onError: (error: unknown) => void,
  ) {}

  /** Adds a provider. Gives the function that removes it. */
  add(provider: SnapshotProvider<U>): () => void {
    this.#providers.add(provider)
    return () => void this.#providers.delete(provider)
  }

  /** The state of the room now, for a member that has no cursor to replay from. */
  async send(session: Session<U>, room: string, cursor: string): Promise<void> {
    if (this.#providers.size === 0) return
    // A second join of the same room during the read uses the queue of the first one.
    const mine = session.hold(room)
    const ops = await this.#read(room, session.user)
    const waiting = mine ? session.release(room) : []
    if (session.closed || !session.rooms.has(room)) return
    const { maxOps } = this.limits
    for (let i = 0; i < ops.length; i += maxOps)
      session.sendNow({ type: 'feed', room, cursor, ops: ops.slice(i, i + maxOps) })
    for (const message of waiting) session.sendNow(message)
  }

  async #read(room: string, user: U | null): Promise<StoreOp[]> {
    const ops: StoreOp[] = []
    for (const provider of [...this.#providers]) {
      try {
        for (const document of (await provider(room, user)) ?? [])
          ops.push({ op: 'upsert', document })
      } catch (error) {
        this.onError(error)
      }
    }
    return ops
  }
}
