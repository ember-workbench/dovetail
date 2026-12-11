// Comments on any record: threads, changes, deletes and resolved threads. A comment is a
// `comment` resource in the store feed, so the members of the comment room of a record see each
// one on each transport. A client writes with an HTTP request (`fetch`). A mention and a reply
// make a notification.
import {
  COMMENT_ACTIONS,
  COMMENT_MAX_BODY,
  COMMENT_MAX_MENTIONS,
  COMMENT_TYPE,
  commentRoom,
} from '@dovetail-ts/protocol'
import type {
  CommentAction,
  CommentResource,
  JsonApiDocument,
  ResourceIdentifier,
} from '@dovetail-ts/protocol'
import type { OtelApi } from './jobs'
import type { NotifyPayload, RoomAction, ServerClock, SnapshotProvider, User } from './server'

/** The part of a Dovetail server that the comments use. */
export interface CommentServer<U extends User = User> {
  publish(room: string, document: JsonApiDocument): string
  notify(userId: string, payload: NotifyPayload): Promise<unknown>
  snapshot(provider: SnapshotProvider<U>): () => void
  authenticate(token: string | undefined): Promise<U | null>
  allows(user: U | null, room: string, action: RoomAction): Promise<boolean>
}

/**
 * Keeps the comments. With more than one process, give each process a store that the processes
 * share. Each method can give a promise.
 */
export interface CommentStore {
  get(id: string): CommentResource | undefined | Promise<CommentResource | undefined>
  /** Stores a new comment, or the new state of a comment. */
  save(comment: CommentResource): void | Promise<void>
  /** The comments of a record, the oldest first. */
  list(target: ResourceIdentifier): readonly CommentResource[] | Promise<readonly CommentResource[]>
}

/** The comments in the memory of one process. For one process, and for tests. */
export class MemoryCommentStore implements CommentStore {
  readonly #comments = new Map<string, CommentResource>()

  get(id: string): CommentResource | undefined {
    const comment = this.#comments.get(id)
    return comment && structuredClone(comment)
  }

  save(comment: CommentResource): void {
    this.#comments.set(comment.id, structuredClone(comment))
  }

  list(target: ResourceIdentifier): CommentResource[] {
    return [...this.#comments.values()]
      .filter(comment => {
        const of = comment.relationships.target.data
        return of.type === target.type && of.id === target.id
      })
      .map(comment => structuredClone(comment))
  }
}

/** A request that the comments refuse. `status` is the HTTP status of the answer. */
export class CommentError extends Error {
  constructor(
    readonly status: 403 | 404 | 422,
    message: string,
  ) {
    super(message)
    this.name = 'CommentError'
  }
}

export interface CommentInit<U extends User = User> {
  /** The record that the comment is about. */
  target: ResourceIdentifier
  author: U
  body: string
  /** The id of the comment that this one answers. The reply goes into the thread of that one. */
  parentId?: string
  /** The ids of the users that the comment mentions. Each one gets a notification. */
  mentions?: readonly string[]
  id?: string
}

export interface RecordCommentsOptions<U extends User = User> {
  store?: CommentStore
  clock?: Pick<ServerClock, 'now'>
  /** Makes the id of a comment that has none. Default `crypto.randomUUID()`. */
  id?: () => string
  /** True when `user` can change and delete the comment of another user. Default: no user can. */
  canModerate?(user: U, comment: CommentResource): boolean | Promise<boolean>
  /** The name of an author, for a person. Default: the `name` of the user, when it is a string. */
  authorName?(user: U): string | null
  /** False sends no notification for a mention or a reply. Default true. */
  notify?: boolean
  /** `import * as otel from '@opentelemetry/api'`: a span for each action, and the trace on the comment. */
  otel?: OtelApi
}

export interface RecordComments<U extends User = User> {
  /** Writes a comment, sends it to the comment room of the record and notifies. */
  create(init: CommentInit<U>): Promise<CommentResource>
  /** Changes the body. Only the author can, or a moderator. */
  edit(id: string, user: U, body: string): Promise<CommentResource>
  /** Deletes a comment: its body goes, and it keeps its place in the thread. */
  remove(id: string, user: U): Promise<CommentResource>
  /** Resolves the thread of a first comment. */
  resolve(id: string, user: U): Promise<CommentResource>
  /** Opens a resolved thread again. */
  reopen(id: string, user: U): Promise<CommentResource>
  /** The comments of a record, the oldest first. */
  list(target: ResourceIdentifier): Promise<readonly CommentResource[]>
  /**
   * The HTTP endpoint: `POST` with `{ "action", ... }` and `Authorization: Bearer <token>`.
   * `create` takes `target`, `body`, and the optional `parentId` and `mentions`. `edit` takes
   * `id` and `body`. `delete`, `resolve` and `reopen` take `id`. Mount it in your HTTP server.
   */
  fetch(request: Request): Promise<Response>
  /** Removes the snapshot provider. */
  stop(): void
}

const JSON_API = { 'content-type': 'application/vnd.api+json' }
/** The most bytes of a request body: the longest comment in UTF-8, and the rest of the request. */
const MAX_BODY = 48 * 1024
/** The most characters of a comment in a notification. */
const EXCERPT = 280
const TITLES: Record<number, string> = {
  400: 'Bad request',
  401: 'Unauthorized',
  403: 'Forbidden',
  405: 'Method not allowed',
  413: 'Content too large',
}

const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: JSON_API })
const refuse = (status: number, title = TITLES[status]) =>
  answer(status, { errors: [{ status: String(status), title }] })

function targetOf(value: unknown): ResourceIdentifier | null {
  if (typeof value !== 'object' || value === null) return null
  const { type, id } = value as { type?: unknown; id?: unknown }
  if (typeof type !== 'string' || typeof id !== 'string') return null
  if (!type || !id || type.includes(':') || type.length + id.length > 512) return null
  return { type, id }
}

function targetOfRoom(room: string): ResourceIdentifier | null {
  const match = /^comments:([^:]+):(.+)$/s.exec(room)
  return match ? { type: match[1]!, id: match[2]! } : null
}

/**
 * Comments on a Dovetail server.
 *
 *     const comments = recordComments(server, { store })
 *     app.post('/dovetail/comments', c => comments.fetch(c.req.raw))
 */
export function recordComments<U extends User = User>(
  server: CommentServer<U>,
  options: RecordCommentsOptions<U> = {},
): RecordComments<U> {
  const store = options.store ?? new MemoryCommentStore()
  const clock = options.clock ?? { now: () => Date.now() }
  const makeId = options.id ?? (() => crypto.randomUUID())
  const { otel } = options
  const nameOf =
    options.authorName ??
    ((user: U) => {
      const name = (user as { name?: unknown }).name
      return typeof name === 'string' ? name : null
    })
  const now = () => new Date(clock.now()).toISOString()

  const stopSnapshot = server.snapshot(async room => {
    const target = targetOfRoom(room)
    if (!target) return null
    const all = await store.list(target)
    return all.length ? [{ data: [...all] }] : null
  })

  function traceparent(): string | null {
    if (!otel) return null
    const carrier: Record<string, string> = {}
    otel.propagation.inject(otel.context.active() as never, carrier)
    return carrier['traceparent'] ?? null
  }

  /** Runs an action in a span. A span has ids only, and never the body of a comment. */
  async function traced(
    action: CommentAction,
    id: string,
    run: (setTarget: (target: ResourceIdentifier) => void) => Promise<CommentResource>,
  ): Promise<CommentResource> {
    if (!otel) return run(() => undefined)
    return otel.trace
      .getTracer('@dovetail-ts/server')
      .startActiveSpan(
        `comment ${action}`,
        { attributes: { 'dovetail.comment.id': id } },
        otel.context.active() as never,
        async span => {
          try {
            return await run(target =>
              span.setAttribute('dovetail.comment.target', `${target.type}:${target.id}`),
            )
          } catch (error) {
            const known = error instanceof Error ? error : new Error(String(error))
            span.recordException(known)
            span.setStatus({ code: otel.SpanStatusCode.ERROR, message: known.message })
            throw error
          } finally {
            span.end()
          }
        },
      )
  }

  function bodyOf(text: string): string {
    const body = text.trim()
    if (!body) throw new CommentError(422, 'The comment is empty')
    if (body.length > COMMENT_MAX_BODY)
      throw new CommentError(422, `The comment has more than ${COMMENT_MAX_BODY} characters`)
    return body
  }

  async function found(id: string): Promise<CommentResource> {
    const comment = await store.get(id)
    if (!comment) throw new CommentError(404, 'There is no such comment')
    return comment
  }

  async function own(comment: CommentResource, user: U): Promise<void> {
    if (comment.relationships.author.data.id === user.id) return
    if ((await options.canModerate?.(user, comment)) === true) return
    throw new CommentError(403, 'Only the author can change this comment')
  }

  /** Stores the new state of a comment and sends it to the room of its record. */
  async function put(comment: CommentResource): Promise<CommentResource> {
    await store.save(comment)
    server.publish(commentRoom(comment.relationships.target.data), {
      data: structuredClone(comment),
    })
    return comment
  }

  /** Changes a comment that is there, in a span. */
  function change(
    action: CommentAction,
    id: string,
    apply: (comment: CommentResource) => Promise<void> | void,
  ): Promise<CommentResource> {
    return traced(action, id, async setTarget => {
      const comment = await found(id)
      setTarget(comment.relationships.target.data)
      await apply(comment)
      return put(comment)
    })
  }

  async function notifyOf(comment: CommentResource, root: CommentResource | undefined) {
    if (options.notify === false) return
    const author = comment.relationships.author.data
    const { body, mentions, authorName } = comment.attributes
    const payload = (verb: string): NotifyPayload => ({
      verb,
      actor: author,
      target: comment.relationships.target.data,
      attributes: { body: body.slice(0, EXCERPT), commentId: comment.id, actorName: authorName },
    })
    const sends = mentions.map(userId => server.notify(userId, payload('mentioned')))
    const first = root?.relationships.author.data.id
    if (first && first !== author.id && !mentions.includes(first))
      sends.push(server.notify(first, payload('replied')))
    // A notification that fails does not undo the comment.
    await Promise.allSettled(sends)
  }

  const setResolved = (action: 'resolve' | 'reopen', id: string) =>
    change(action, id, comment => {
      if (comment.relationships.parent.data)
        throw new CommentError(422, 'Only the first comment of a thread can be resolved')
      comment.attributes.resolvedAt = action === 'resolve' ? now() : null
    })

  const comments: RecordComments<U> = {
    create(init) {
      const id = init.id ?? makeId()
      return traced('create', id, async setTarget => {
        const target = { type: init.target.type, id: init.target.id }
        setTarget(target)
        const body = bodyOf(init.body)
        let root: CommentResource | undefined
        if (init.parentId !== undefined) {
          const parent = await store.get(init.parentId)
          const of = parent?.relationships.target.data
          if (!parent || of?.type !== target.type || of.id !== target.id)
            throw new CommentError(422, 'The parent is not a comment of this record')
          // A thread has one level: a reply to a reply goes to the first comment.
          const first = parent.relationships.parent.data
          root = first ? await store.get(first.id) : parent
        }
        const mentions = [...new Set(init.mentions ?? [])]
          .filter(userId => userId !== init.author.id)
          .slice(0, COMMENT_MAX_MENTIONS)
        const comment: CommentResource = {
          type: COMMENT_TYPE,
          id,
          attributes: {
            body,
            createdAt: now(),
            editedAt: null,
            deletedAt: null,
            resolvedAt: null,
            authorName: nameOf(init.author),
            mentions,
            traceparent: traceparent(),
          },
          relationships: {
            author: { data: { type: 'user', id: init.author.id } },
            target: { data: target },
            parent: { data: root ? { type: COMMENT_TYPE, id: root.id } : null },
          },
        }
        await put(comment)
        await notifyOf(comment, root)
        return comment
      })
    },

    edit: (id, user, body) =>
      change('edit', id, async comment => {
        await own(comment, user)
        if (comment.attributes.deletedAt) throw new CommentError(422, 'The comment is deleted')
        comment.attributes.body = bodyOf(body)
        comment.attributes.editedAt = now()
      }),

    remove: (id, user) =>
      change('delete', id, async comment => {
        await own(comment, user)
        comment.attributes.body = ''
        comment.attributes.mentions = []
        comment.attributes.deletedAt ??= now()
      }),

    resolve: id => setResolved('resolve', id),
    reopen: id => setResolved('reopen', id),

    async list(target) {
      return store.list(target)
    },

    async fetch(request) {
      if (request.method !== 'POST') return refuse(405)
      const header = request.headers.get('authorization') ?? ''
      const user = await server.authenticate(
        header.startsWith('Bearer ') ? header.slice(7) : undefined,
      )
      if (!user) return refuse(401)
      const text = await request.text()
      if (text.length > MAX_BODY) return refuse(413)
      let asked: Record<string, unknown>
      try {
        const parsed: unknown = JSON.parse(text)
        if (typeof parsed !== 'object' || parsed === null) return refuse(400)
        asked = parsed as Record<string, unknown>
      } catch {
        return refuse(400)
      }
      const action = asked['action'] as CommentAction
      if (!COMMENT_ACTIONS.includes(action)) return refuse(400)
      const { id, body, parentId, mentions } = asked
      try {
        if (action === 'create') {
          const target = targetOf(asked['target'])
          const valid =
            target &&
            typeof body === 'string' &&
            (parentId === undefined || typeof parentId === 'string') &&
            (mentions === undefined ||
              (Array.isArray(mentions) && mentions.every(m => typeof m === 'string')))
          if (!valid) return refuse(400)
          if (!(await server.allows(user, commentRoom(target), 'write'))) return refuse(403)
          const created = await comments.create({
            target,
            author: user,
            body,
            ...(parentId === undefined ? {} : { parentId }),
            ...(mentions === undefined ? {} : { mentions: mentions as string[] }),
          })
          return answer(200, { data: created })
        }
        if (typeof id !== 'string' || (action === 'edit' && typeof body !== 'string'))
          return refuse(400)
        const comment = await found(id)
        const room = commentRoom(comment.relationships.target.data)
        if (!(await server.allows(user, room, 'write'))) return refuse(403)
        const changed =
          action === 'edit'
            ? await comments.edit(id, user, body as string)
            : action === 'delete'
              ? await comments.remove(id, user)
              : await comments[action](id, user)
        return answer(200, { data: changed })
      } catch (error) {
        if (error instanceof CommentError) return refuse(error.status, error.message)
        throw error
      }
    },

    stop: stopSnapshot,
  }
  return comments
}
