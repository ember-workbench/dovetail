// The checks of the join right after the join (ADR 0045). The host asks for them when it takes a
// right away, because a session in a room gets its content with no other check.
import type { ErrorCode } from '@dovetail-ts/protocol'
import type { User } from './options'
import type { RoomRules } from './room-rules'
import type { Rooms } from './rooms'
import type { Session } from './session'

const MESSAGES = {
  forbidden: 'You cannot read this room now.',
  internal: 'Internal error.',
} satisfies Partial<Record<ErrorCode, string>>

/** An `AccessTarget`, or the `room` and the `user` of a bus message. */
export type Target = { room?: string; user?: string }

export class AccessChecks<U extends User> {
  /** The number of checks that started. A join asks again when it changed during its hook. */
  started = 0

  constructor(
    readonly sessions: ReadonlySet<Session<U>>,
    readonly rooms: Rooms<U>,
    readonly rules: RoomRules<U>,
    /** Gets each exception of the `authorize` hook. */
    readonly onError: (error: unknown) => void,
  ) {}

  /**
   * Asks again for the join right of each session of the target, and removes the sessions with no
   * right. It does not wait for the frames in work, so a hook of a frame can wait for it. Gives
   * the number of removals.
   */
  async run(target: Target): Promise<number> {
    this.started++
    const checks = [...this.#joined(target)].map(([session, room]) => this.#check(session, room))
    return (await Promise.all(checks)).filter(Boolean).length
  }

  /** The joined rooms of the target, each with its session. */
  *#joined({ room, user }: Target): Generator<[Session<U>, string]> {
    for (const session of this.sessions) {
      if (user !== undefined && session.user?.id !== user) continue
      for (const name of session.rooms)
        if (room === undefined || name === room) yield [session, name]
    }
  }

  /** Removes the session from the room when it has no join right. True when it removed it. */
  async #check(session: Session<U>, room: string): Promise<boolean> {
    const refusal = await this.#refusal(session, room)
    // The session can leave the room, or close, during the hook.
    if (!refusal || !session.rooms.has(room)) return false
    this.rooms.leave(session, room)
    session.send({ type: 'error', code: refusal, room, message: MESSAGES[refusal] })
    return true
  }

  /** The code of the refusal, or undefined. With an exception, no one knows that the right stays. */
  async #refusal(session: Session<U>, room: string): Promise<keyof typeof MESSAGES | undefined> {
    try {
      return (await this.rules.allows(session.user, room, 'join')) ? undefined : 'forbidden'
    } catch (error) {
      this.onError(error)
      return 'internal'
    }
  }
}
