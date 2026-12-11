// The comments of one record, with tracked state. A server keeps the comments (`recordComments`
// of `@dovetail-ts/server`, or the board of the Rails or Django server), and sends each one as a
// `comment` resource in the store feed. This reads the feed of the comment room, and writes with
// HTTP requests.
import { tracked } from '@glimmer/tracking'
import type { Connection } from '@dovetail-ts/core'
import { COMMENT_TYPE, commentRoom, isComment } from '@dovetail-ts/protocol'
import type {
  CommentAction,
  CommentResource,
  Resource,
  ResourceIdentifier,
} from '@dovetail-ts/protocol'

export interface LiveCommentsOptions {
  /** The URL of the comment endpoint of the server, as `/dovetail/comments`. */
  url: string
  /** The id of the local user. */
  userId: string
  /** Sends the HTTP requests. The default is the global `fetch`. */
  fetch?: (url: string, init?: RequestInit) => Promise<Response>
  /** The token of the user. It goes in `Authorization: Bearer <token>`. */
  getToken?: () => string | undefined | Promise<string | undefined>
}

/** A first comment and its replies, the oldest first. */
export interface CommentThread {
  root: CommentResource
  replies: readonly CommentResource[]
}

/** A person that a comment can mention. */
export interface CommentPerson {
  id: string
  name: string
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * The ids of the people that a body names with `@`, as `@Ana`. The name must be whole: `@Ben`
 * does not name Benedict. The case of the letters does not matter.
 */
export function mentionsIn(body: string, people: readonly CommentPerson[]): string[] {
  return people
    .filter(person =>
      new RegExp(`(^|[^\\p{L}\\p{N}_])@${escaped(person.name)}(?![\\p{L}\\p{N}_])`, 'iu').test(
        body,
      ),
    )
    .map(person => person.id)
}

/** The comments of one record, live. `dovetail.comments(owner, target)` of the service makes one. */
export class LiveComments {
  /** The comments of the record, the oldest first. A deleted comment is there, with no body. */
  @tracked comments: readonly CommentResource[] = []
  /** The message of the last request that failed, or null. */
  @tracked error: string | null = null
  /** True while a request is in progress. */
  @tracked pending = false

  readonly target: ResourceIdentifier
  readonly #options: LiveCommentsOptions
  #byId = new Map<string, CommentResource>()
  #stops: (() => void)[] = []
  #destroyed = false

  constructor(connection: Connection, target: ResourceIdentifier, options: LiveCommentsOptions) {
    this.target = { type: target.type, id: target.id }
    this.#options = options
    const room = commentRoom(target)
    this.#stops.push(
      connection.onFeed(room, message => {
        for (const op of message.ops) {
          if (op.op === 'delete') {
            if (op.ref.type === COMMENT_TYPE) this.#byId.delete(op.ref.id)
            continue
          }
          const data = op.document.data
          for (const resource of Array.isArray(data) ? data : data ? [data] : [])
            this.#take(resource)
        }
        this.#publish()
      }),
      connection.retain(room),
    )
  }

  /** The threads, in the order of their first comments. */
  get threads(): CommentThread[] {
    const threads = new Map<string, { root: CommentResource; replies: CommentResource[] }>()
    for (const comment of this.comments) {
      const parent = comment.relationships.parent.data?.id
      const thread = parent === undefined ? undefined : threads.get(parent)
      if (thread) thread.replies.push(comment)
      // A reply whose first comment is not here is a thread of its own.
      else threads.set(comment.id, { root: comment, replies: [] })
    }
    return [...threads.values()]
  }

  /** The number of comments that are not deleted. */
  get count(): number {
    return this.comments.filter(comment => comment.attributes.deletedAt === null).length
  }

  /** True when the local user wrote the comment. */
  isMine = (comment: CommentResource): boolean =>
    comment.relationships.author.data.id === this.#options.userId

  /** True when the comment mentions the local user. */
  mentionsMe = (comment: CommentResource): boolean =>
    comment.attributes.mentions.includes(this.#options.userId)

  /** Writes a comment. Gives undefined when the request failed: `error` has the message. */
  add = (
    body: string,
    more: { parentId?: string; mentions?: readonly string[] } = {},
  ): Promise<CommentResource | undefined> =>
    this.#send({
      action: 'create',
      target: this.target,
      body,
      ...(more.parentId === undefined ? {} : { parentId: more.parentId }),
      ...(more.mentions?.length ? { mentions: more.mentions } : {}),
    })

  /** Changes the body of a comment of the local user. */
  edit = (id: string, body: string) => this.#send({ action: 'edit', id, body })

  /** Deletes a comment: its body goes, and it keeps its place in the thread. */
  remove = (id: string) => this.#send({ action: 'delete', id })

  /** Resolves the thread of a first comment. */
  resolve = (id: string) => this.#send({ action: 'resolve', id })

  /** Opens a resolved thread again. */
  reopen = (id: string) => this.#send({ action: 'reopen', id })

  /** Leaves the room and stops. */
  destroy(): void {
    this.#destroyed = true
    for (const stop of this.#stops.splice(0)) stop()
  }

  async #send(
    request: { action: CommentAction } & Record<string, unknown>,
  ): Promise<CommentResource | undefined> {
    this.pending = true
    try {
      const token = await this.#options.getToken?.()
      const fetch = this.#options.fetch ?? globalThis.fetch.bind(globalThis)
      const response = await fetch(this.#options.url, {
        method: 'POST',
        headers: {
          accept: 'application/vnd.api+json',
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(request),
      })
      const answer = (await response.json().catch(() => null)) as {
        data?: Resource
        errors?: { title?: string }[]
      } | null
      if (response.status !== 200)
        throw new Error(answer?.errors?.[0]?.title || `The server answered ${response.status}.`)
      this.error = null
      // The feed sends the comment too. This shows it when the feed is late.
      const comment = answer?.data
      if (!comment || !this.#take(comment)) return undefined
      this.#publish()
      return comment
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error)
      return undefined
    } finally {
      this.pending = false
    }
  }

  #take(resource: Resource): resource is CommentResource {
    if (this.#destroyed || !isComment(resource)) return false
    const { type, id } = resource.relationships.target.data
    if (type !== this.target.type || id !== this.target.id) return false
    this.#byId.set(resource.id, resource)
    return true
  }

  #publish(): void {
    // The sort is stable: two comments of the same time stay in the order of their arrival.
    this.comments = [...this.#byId.values()].sort((a, b) =>
      a.attributes.createdAt.localeCompare(b.attributes.createdAt),
    )
  }
}
