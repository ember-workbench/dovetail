// Tracked wrappers of the core objects of a room. The core has no framework code (ADR 0011), so
// these copy each change of its state into a tracked field.
import { tracked } from '@glimmer/tracking'
import type {
  DocSession,
  PresencePointer,
  PresenceRoom,
  PresenceState,
  ProtocolError,
} from '@dovetail-ts/core'
import type { DocHandle, JsonObject } from '@dovetail-ts/crdt'

/**
 * What the presence components read: a state, and the calls for the local user. A
 * `LivePresence` has this shape. A story can give a plain object.
 */
export interface PresenceSource {
  readonly state: PresenceState
  activity?(): void
  setPointer?(pointer: PresencePointer | null): void
  typing?(): void
  /** Sets other JSON fields of the local state. A null value removes a field. */
  set?(fields: JsonObject): void
}

/** The presence of a room, with a tracked `state`. */
export class LivePresence implements PresenceSource {
  @tracked state: PresenceState
  readonly room: string
  readonly presence: PresenceRoom
  readonly #stop: () => void

  constructor(room: string, presence: PresenceRoom) {
    this.room = room
    this.presence = presence
    this.state = presence.state
    this.#stop = presence.subscribe(state => (this.state = state))
  }

  activity(): void {
    this.presence.activity()
  }

  setPointer(pointer: PresencePointer | null): void {
    this.presence.setPointer(pointer)
  }

  typing(): void {
    this.presence.typing()
  }

  stopTyping(): void {
    this.presence.stopTyping()
  }

  set(fields: JsonObject): void {
    this.presence.set(fields)
  }

  destroy(): void {
    this.#stop()
    this.presence.destroy()
  }
}

/** A CRDT document of a room, synced by a `DocSession`, with a tracked `synced` and `refusal`. */
export class LiveDoc {
  @tracked synced = false
  /** Why the server does not have each local update (`DocSession.refusal`), or undefined. */
  @tracked refusal: ProtocolError | undefined
  /**
   * True when the session started: the stored updates are in the document. A local update
   * before the start is not lost: it waits in the storage, and the session sends it.
   */
  @tracked started = false
  /** The session, when it started. */
  session: DocSession | undefined
  /** Resolves when the session started. */
  readonly ready: Promise<void>
  readonly room: string
  readonly handle: DocHandle
  #destroyed: Promise<void> | undefined

  constructor(room: string, handle: DocHandle, makeSession: () => Promise<DocSession>) {
    this.room = room
    this.handle = handle
    this.ready = this.#start(makeSession)
  }

  async #start(makeSession: () => Promise<DocSession>): Promise<void> {
    const session = await makeSession()
    if (this.#destroyed) return
    this.session = session
    session.onSyncChange(synced => (this.synced = synced))
    session.onRefusalChange(refusal => (this.refusal = refusal))
    await session.start()
    this.started = true
  }

  /** Stops the session and destroys the document. A second call gives the same promise. */
  destroy(): Promise<void> {
    this.#destroyed ??= (async () => {
      await this.ready.catch(() => {})
      await this.session?.destroy()
      this.handle.destroy()
    })()
    return this.#destroyed
  }
}
