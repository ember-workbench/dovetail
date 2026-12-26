// The data of the record lock stories and render tests: a live in-page server with record
// locks, and the lock of one note for two users.
import { Connection } from '@dovetail-ts/core'
import { LiveLock } from '@dovetail-ts/ember'
import type { ResourceIdentifier } from '@dovetail-ts/protocol'
import { inPageServer, recordLocks } from '@dovetail-ts/server/browser'

export const NOTE: ResourceIdentifier = { type: 'note', id: '1' }

interface Person {
  id: string
  name: string
}

const PEOPLE: Record<string, Person> = {
  u1: { id: 'u1', name: 'Ana Lima' },
  u2: { id: 'u2', name: 'Ben Okafor' },
}

/**
 * An in-page server with record locks, and the lock of the note as Ana sees it and as Ben sees
 * it. The token of a user is the id. The HTTP requests go to the lock endpoint in the page.
 */
export class LockDemo {
  /** True when a user can take the lock from its holder. */
  canTakeOver: boolean
  readonly page = inPageServer<Person>({
    authenticate: token => (token ? (PEOPLE[token] ?? null) : null),
    authorize: () => true,
  })
  readonly locks = recordLocks(this.page.server, { canTakeOver: () => this.canTakeOver })
  readonly #connections: Connection[] = []
  /** The requests of the lock endpoint: give it to the service as `recordLocks.fetch`. */
  fetch = (url: string, init?: RequestInit): Promise<Response> =>
    this.locks.fetch(new Request(new URL(url, 'https://demo.test'), init))
  readonly ana = this.#lock('u1')
  readonly ben = this.#lock('u2')

  constructor(options: { canTakeOver?: boolean } = {}) {
    this.canTakeOver = options.canTakeOver ?? false
    // The state of a connection is tracked, so it connects after the render that made it.
    void Promise.resolve().then(() => this.#connections.forEach(c => c.connect()))
  }

  #lock(userId: string): LiveLock {
    const getToken = () => userId
    const connection = new Connection({ transport: () => this.page.connect(), getToken })
    this.#connections.push(connection)
    return new LiveLock(connection, NOTE, {
      url: '/dovetail/locks',
      userId,
      getToken,
      fetch: this.fetch,
    })
  }

  stop(): void {
    this.ana.destroy()
    this.ben.destroy()
    this.locks.stop()
    for (const connection of this.#connections) connection.close()
  }
}
