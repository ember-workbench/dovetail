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
import { actionEndpoint, answer, refuse, targetOf, targetOfRoom } from './action-endpoint'
import type { ActionRequest } from './action-endpoint'
import { MODULE_CLOCK, publishTo, randomId, userName } from './module-tools'
import type { NotifyPayload, RoomAction, ServerClock, SnapshotProvider, User } from './options'
import { inSpan, traceparentOf } from './trace'
import type { OtelApi } from './trace'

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

/** The most bytes of a request body: the longest comment in UTF-8, and the rest of the request. */
const MAX_BODY = 48 * 1024
/** The most characters of a comment in a notification. */
const EXCERPT = 280

const isText = (value: unknown): value is string => typeof value === 'string'
const isOptionalText = (value: unknown): value is string | undefined =>
  value === undefined || isText(value)
const isOptionalList = (value: unknown): value is string[] | undefined =>
  value === undefined || (Array.isArray(value) && value.every(isText))

/** The parts of `recordComments` that its HTTP endpoint uses. */
interface Desk<U extends User> {
  server: CommentServer<U>
  comments: RecordComments<U>
  /** The comment with the id. It throws a `CommentError` when there is none. */
  found(id: string): Promise<CommentResource>
}
type CommentRequest<U extends User> = ActionRequest<U, CommentAction>

/** The fields of a `create` request, or null when one of them is not valid. */
function createFields({ target: record, body, parentId, mentions }: Record<string, unknown>) {
  const target = targetOf(record)
  if (!target || !isText(body)) return null
  if (!isOptionalText(parentId) || !isOptionalList(mentions)) return null
  return { target, body, parentId, mentions }
}

async function answerCreate<U extends User>(
  { server, comments }: Desk<U>,
  { user, fields }: CommentRequest<U>,
): Promise<Response> {
  const valid = createFields(fields)
  if (!valid) return refuse(400)
  if (!(await server.allows(user, commentRoom(valid.target), 'write'))) return refuse(403)
  return answer(200, { data: await comments.create({ ...valid, author: user }) })
}

async function answerChange<U extends User>(
  { server, comments, found }: Desk<U>,
  { user, fields: { id, body } }: CommentRequest<U>,
  action: Exclude<CommentAction, 'create'>,
): Promise<Response> {
  if (!isText(id) || (action === 'edit' && !isText(body))) return refuse(400)
  const comment = await found(id)
  const room = commentRoom(comment.relationships.target.data)
  if (!(await server.allows(user, room, 'write'))) return refuse(403)
  const changes = {
    edit: () => comments.edit(id, user, body as string),
    delete: () => comments.remove(id, user),
    resolve: () => comments.resolve(id, user),
    reopen: () => comments.reopen(id, user),
  }
  return answer(200, { data: await changes[action]() })
}

async function answerRequest<U extends User>(
  desk: Desk<U>,
  request: CommentRequest<U>,
): Promise<Response> {
  const { action } = request
  return action === 'create' ? answerCreate(desk, request) : answerChange(desk, request, action)
}

function bodyOf(text: string): string {
  const body = text.trim()
  if (!body) throw new CommentError(422, 'The comment is empty')
  if (body.length > COMMENT_MAX_BODY)
    throw new CommentError(422, `The comment has more than ${COMMENT_MAX_BODY} characters`)
  return body
}

/** The users that a new comment mentions: each one once, and not the author. */
const mentionsOf = ({ mentions = [], author }: CommentInit) =>
  [...new Set(mentions)].filter(userId => userId !== author.id).slice(0, COMMENT_MAX_MENTIONS)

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
  const {
    store = new MemoryCommentStore(),
    clock = MODULE_CLOCK,
    id: makeId = randomId,
    authorName: nameOf = userName,
    otel,
  } = options
  const now = () => new Date(clock.now()).toISOString()

  const stopSnapshot = server.snapshot(async room => {
    const target = targetOfRoom('comments', room)
    if (!target) return null
    const all = await store.list(target)
    return all.length ? [{ data: [...all] }] : null
  })

  /** Runs an action in a span. A span has ids only, and never the body of a comment. */
  function traced(
    action: CommentAction,
    id: string,
    run: (setTarget: (target: ResourceIdentifier) => void) => Promise<CommentResource>,
  ): Promise<CommentResource> {
    const attributes = { 'dovetail.comment.id': id }
    return inSpan(otel, { name: `comment ${action}`, attributes }, span =>
      run(({ type, id: record }) =>
        span.setAttribute('dovetail.comment.target', `${type}:${record}`),
      ),
    )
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
    publishTo(server, [commentRoom(comment.relationships.target.data)], comment)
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

  /** The first comment of the thread that a reply goes into. */
  async function rootOf(parentId: string, target: ResourceIdentifier) {
    const parent = await store.get(parentId)
    const of = parent?.relationships.target.data
    if (!parent || of?.type !== target.type || of.id !== target.id)
      throw new CommentError(422, 'The parent is not a comment of this record')
    // A thread has one level: a reply to a reply goes to the first comment.
    const first = parent.relationships.parent.data
    return first ? store.get(first.id) : parent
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
        const root = init.parentId === undefined ? undefined : await rootOf(init.parentId, target)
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
            mentions: mentionsOf(init),
            traceparent: traceparentOf(otel),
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

    fetch: actionEndpoint(
      server,
      { actions: COMMENT_ACTIONS, most: MAX_BODY, refusal: CommentError },
      request => answerRequest({ server, comments, found }, request),
    ),

    stop: stopSnapshot,
  }
  return comments
}
