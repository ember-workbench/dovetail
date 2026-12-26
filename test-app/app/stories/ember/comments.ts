// The data of the comment stories and render tests: a live in-page server with comments, and
// the comments of one note for two users.
import { Connection } from '@dovetail-ts/core'
import { LiveComments } from '@dovetail-ts/ember'
import type { CommentPerson } from '@dovetail-ts/ember'
import type { ResourceIdentifier } from '@dovetail-ts/protocol'
import { inPageServer, recordComments } from '@dovetail-ts/server/browser'

export const NOTE: ResourceIdentifier = { type: 'note', id: '1' }

export const PEOPLE: readonly CommentPerson[] = [
  { id: 'u1', name: 'Ana Lima' },
  { id: 'u2', name: 'Ben Okafor' },
]

const BY_ID = new Map(PEOPLE.map(person => [person.id, person]))

/** A fixed time for the stories, so each render shows the same text. */
export const formatTime = (iso: string): string => iso.slice(0, 16).replace('T', ' ')

/**
 * An in-page server with comments, and the comments of the note as Ana sees them and as Ben
 * sees them. The token of a user is the id. The HTTP requests go to the comment endpoint in the
 * page.
 */
export class CommentDemo {
  /** True when a user can delete the comment of another user. */
  canModerate: boolean
  #time = Date.parse('2026-12-11T09:00:00Z')
  #next = 1
  readonly page = inPageServer<CommentPerson>({
    authenticate: token => (token ? (BY_ID.get(token) ?? null) : null),
    authorize: () => true,
  })
  readonly server = recordComments(this.page.server, {
    canModerate: () => this.canModerate,
    // Each comment is one minute after the one before it.
    clock: { now: () => (this.#time += 60_000) },
    id: () => `c${this.#next++}`,
  })
  readonly #connections: Connection[] = []
  /** The requests of the comment endpoint: give it to the service as `comments.fetch`. */
  fetch = (url: string, init?: RequestInit): Promise<Response> =>
    this.server.fetch(new Request(new URL(url, 'https://demo.test'), init))
  readonly ana = this.#comments('u1')
  readonly ben = this.#comments('u2')

  constructor(options: { canModerate?: boolean } = {}) {
    this.canModerate = options.canModerate ?? false
    // The state of a connection is tracked, so it connects after the render that made it.
    void Promise.resolve().then(() => this.#connections.forEach(c => c.connect()))
  }

  /** Two threads: one with a reply, and one that is resolved. */
  async seed(): Promise<void> {
    const [ana, ben] = PEOPLE as [CommentPerson, CommentPerson]
    const first = await this.server.create({
      target: NOTE,
      author: ana,
      body: 'Is the date of the launch final?',
    })
    await this.server.create({
      target: NOTE,
      author: ben,
      body: 'Yes. @Ana Lima, the date is 14 January.',
      parentId: first.id,
      mentions: [ana.id],
    })
    const second = await this.server.create({
      target: NOTE,
      author: ben,
      body: 'The title has a spelling error.',
    })
    await this.server.resolve(second.id, ana)
  }

  #comments(userId: string): LiveComments {
    const getToken = () => userId
    const connection = new Connection({ transport: () => this.page.connect(), getToken })
    this.#connections.push(connection)
    return new LiveComments(connection, NOTE, {
      url: '/dovetail/comments',
      userId,
      getToken,
      fetch: this.fetch,
    })
  }

  stop(): void {
    this.ana.destroy()
    this.ben.destroy()
    this.server.stop()
    for (const connection of this.#connections) connection.close()
  }
}
