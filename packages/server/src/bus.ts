// The bus between the servers of one app (ADR 0027). Each server sends the changes of its rooms
// to the bus, and gives the changes of the other servers to the members of its rooms.
import type { JsonObject, StoreOp } from '@dovetail-ts/protocol'

/** A change of a room on one server. `server` is the id of that server. */
export type BusMessage =
  /** Ops of the store feed: a publish, a remove, a write or a notification. */
  | { type: 'feed'; server: string; room: string; ops: StoreOp[] }
  /** A doc update that the server stored. `origin` is the session that sent it. */
  | {
      type: 'doc-update'
      server: string
      room: string
      doc: string
      update: string
      origin: string
    }
  /** An awareness state of a client, or null when it goes. */
  | {
      type: 'awareness'
      server: string
      room: string
      clientId: string
      state: JsonObject | null
    }
  /**
   * A frame of a `POST /sse`, for the server that has the stream (ADR 0028). `auth` is the
   * SHA-256 (hex) of the `Authorization` header of the POST, so the bus carries no token.
   */
  | { type: 'frame'; server: string; connection: string; auth: string; text: string }
  /**
   * A signal for a session of another server (ADR 0033). The server of the sender made all the
   * checks. `from` is the session of the sender, `to` the session of the target, and `user` the
   * user of the sender, when it has one.
   */
  | {
      type: 'signal'
      server: string
      room: string
      from: string
      to: string
      user?: { id: string }
      data: JsonObject
    }
  /**
   * Asks each server to check the join right of its sessions again (ADR 0045), in `room`, of the
   * user `user`, or of that user in that room.
   */
  | { type: 'reauthorize'; server: string; room?: string; user?: string }

/**
 * Carries the changes of the rooms between the servers of one app, for example with Redis
 * pub/sub or Postgres LISTEN/NOTIFY.
 */
export interface ServerBus {
  /**
   * Sends a message to each server, this server too. The messages of one server must come in the
   * order of `publish`. A message must come before each message that a server sends after this
   * `publish` resolves, so the SSE frames of a client keep their order. Postgres NOTIFY and Redis
   * pub/sub do this. An error goes to `onError` of the server.
   */
  publish(message: BusMessage): void | Promise<void>
  /** Calls `listener` with each message. Gives a function that stops it. */
  subscribe(listener: (message: BusMessage) => void): () => void
}

/**
 * A ServerBus in memory, for tests with more than one server in one process. It gives each
 * message to each listener in a later microtask, in the order of `publish`.
 */
export class MemoryServerBus implements ServerBus {
  #listeners = new Set<(message: BusMessage) => void>()

  /** The number of listeners. */
  get listeners(): number {
    return this.#listeners.size
  }

  async publish(message: BusMessage): Promise<void> {
    // A copy, as a real bus sends bytes: a listener cannot change the message of another.
    const text = JSON.stringify(message)
    await Promise.resolve()
    for (const listener of [...this.#listeners]) listener(JSON.parse(text) as BusMessage)
  }

  subscribe(listener: (message: BusMessage) => void): () => void {
    const own = (message: BusMessage) => listener(message)
    this.#listeners.add(own)
    return () => void this.#listeners.delete(own)
  }
}
