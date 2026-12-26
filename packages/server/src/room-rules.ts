// The rules of the rooms: who can join a room, write to it and send signals in it.
import { isUserRoom, userRoom } from '@dovetail-ts/protocol'
import type { DovetailServerOptions, RoomAction, RoomGuard, User } from './options'
import { Refusal } from './session'
import type { Session } from './session'

export class RoomRules<U extends User> {
  readonly #options: Pick<DovetailServerOptions<U>, 'authorize' | 'signals'>
  readonly #guards = new Set<RoomGuard<U>>()

  constructor(options: Pick<DovetailServerOptions<U>, 'authorize' | 'signals'>) {
    this.#options = options
  }

  /** Adds the rule of a module. Gives the function that removes it. */
  add(rule: RoomGuard<U>): () => void {
    this.#guards.add(rule)
    return () => void this.#guards.delete(rule)
  }

  /** The rule of the per-user rooms, then the guards of the modules, then the `authorize` hook. */
  async allows(user: U | null, room: string, action: RoomAction): Promise<boolean> {
    if (isUserRoom(room) && (user === null || room !== userRoom(user.id))) return false
    for (const rule of [...this.#guards]) {
      const decided = await rule(user, room, action)
      if (decided !== undefined) return decided === true
    }
    if (!this.#options.authorize) return true
    return (await this.#options.authorize(user, room, action)) === true
  }

  async allowsSignals(user: U | null, room: string): Promise<boolean> {
    const allow = this.#options.signals
    return (typeof allow === 'function' ? await allow(user, room) : allow) === true
  }

  /** Throws when the session is not in the room. */
  checkJoined(session: Session<U>, room: string): void {
    if (!session.rooms.has(room)) throw new Refusal('not-joined', 'Join the room first.')
  }

  /** A write, a doc update and a step 2 change the room, so each one needs the write right. */
  async checkWrite(session: Session<U>, room: string): Promise<void> {
    this.checkJoined(session, room)
    if (!(await this.allows(session.user, room, 'write')))
      throw new Refusal('forbidden', 'You cannot write to this room.')
  }
}
