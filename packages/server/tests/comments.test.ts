import { describe, expect, it } from 'vitest'
import type { CommentResource, JsonApiDocument } from '@dovetail-ts/protocol'
import { FakeClock } from '../../test-support/src/index.ts'
import { MemoryCommentStore, recordComments } from '../src/index.ts'
import type {
  NotifyPayload,
  OtelApi,
  RecordCommentsOptions,
  SnapshotProvider,
} from '../src/index.ts'

const START = Date.parse('2026-12-11T09:00:00.000Z')
const note = { type: 'note', id: '1' }
const ana = { id: 'u1', name: 'Ana' }
const ben = { id: 'u2', name: 'Ben' }
const cy = { id: 'u3', name: 'Cy' }
type Person = typeof ana

/** A server that keeps each publish and each notification. Tokens are user ids. */
function setup(options: RecordCommentsOptions<Person> = {}, forbidden: string[] = []) {
  const clock = new FakeClock(START)
  const feed: { room: string; comment: CommentResource }[] = []
  const notified: { userId: string; payload: NotifyPayload }[] = []
  const providers: SnapshotProvider<Person>[] = []
  let next = 0
  const server = {
    publish(room: string, document: JsonApiDocument) {
      feed.push({ room, comment: structuredClone(document.data as CommentResource) })
      return 'c1'
    },
    notify(userId: string, payload: NotifyPayload) {
      notified.push({ userId, payload })
      return Promise.resolve({})
    },
    snapshot(provider: SnapshotProvider<Person>) {
      providers.push(provider)
      return () => void providers.splice(providers.indexOf(provider), 1)
    },
    authenticate: (token: string | undefined) =>
      Promise.resolve([ana, ben, cy].find(user => user.id === token) ?? null),
    allows: (user: Person | null, room: string, action: 'join' | 'write') =>
      Promise.resolve(!forbidden.includes(`${user?.id}:${room}:${action}`)),
  }
  const comments = recordComments(server, { clock, id: () => `c${++next}`, ...options })
  const snapshot = async (room: string) =>
    (await Promise.all(providers.map(p => p(room, null))))
      .flatMap(d => d ?? [])
      .flatMap(d => d.data as CommentResource[])
  const post = (token: string | null, body: unknown) =>
    comments.fetch(
      new Request('https://app.test/dovetail/comments', {
        method: 'POST',
        headers: token ? { authorization: `Bearer ${token}` } : {},
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
    )
  return { clock, feed, notified, comments, snapshot, providers, post }
}

const commentOf = (
  id: string,
  author: Person,
  body: string,
  attributes: Partial<CommentResource['attributes']> = {},
  parent: string | null = null,
) => ({
  type: 'comment',
  id,
  attributes: {
    body,
    createdAt: '2026-12-11T09:00:00.000Z',
    editedAt: null,
    deletedAt: null,
    resolvedAt: null,
    authorName: author.name,
    mentions: [],
    traceparent: null,
    ...attributes,
  },
  relationships: {
    author: { data: { type: 'user', id: author.id } },
    target: { data: note },
    parent: { data: parent ? { type: 'comment', id: parent } : null },
  },
})

describe('recordComments', () => {
  it('stores a comment and sends it to the comment room of the record', async () => {
    const { comments, feed } = setup()
    const comment = await comments.create({ target: note, author: ana, body: '  Looks good  ' })
    expect(comment).toEqual(commentOf('c1', ana, 'Looks good'))
    expect(feed).toEqual([{ room: 'comments:note:1', comment }])
    expect(await comments.list(note)).toEqual([comment])
  })

  it('refuses an empty body, and a body that is too long', async () => {
    const { comments } = setup()
    await expect(comments.create({ target: note, author: ana, body: '   ' })).rejects.toThrow(
      /empty/,
    )
    await expect(
      comments.create({ target: note, author: ana, body: 'x'.repeat(10_001) }),
    ).rejects.toThrow(/10000/)
  })

  it('puts a reply in the thread of its parent, and a reply to a reply in the same thread', async () => {
    const { comments } = setup()
    await comments.create({ target: note, author: ana, body: 'First' })
    const reply = await comments.create({ target: note, author: ben, body: 'Yes', parentId: 'c1' })
    expect(reply.relationships.parent.data).toEqual({ type: 'comment', id: 'c1' })
    const deep = await comments.create({ target: note, author: ana, body: 'Ok', parentId: 'c2' })
    expect(deep.relationships.parent.data).toEqual({ type: 'comment', id: 'c1' })
    await expect(
      comments.create({ target: note, author: ana, body: 'x', parentId: 'none' }),
    ).rejects.toThrow(/parent/)
    await expect(
      comments.create({
        target: { type: 'note', id: '2' },
        author: ana,
        body: 'x',
        parentId: 'c1',
      }),
    ).rejects.toThrow(/parent/)
  })

  it('lets the author change the body, and no other user', async () => {
    const { comments, feed, clock } = setup()
    await comments.create({ target: note, author: ana, body: 'First' })
    clock.tick(60_000)
    const edited = await comments.edit('c1', ana, 'First, with a fix')
    expect(edited).toEqual(
      commentOf('c1', ana, 'First, with a fix', { editedAt: '2026-12-11T09:01:00.000Z' }),
    )
    expect(feed.at(-1)?.comment).toEqual(edited)
    await expect(comments.edit('c1', ben, 'Mine')).rejects.toThrow(/author/)
    await expect(comments.edit('none', ana, 'x')).rejects.toThrow(/no such comment/)
    await expect(comments.edit('c1', ana, ' ')).rejects.toThrow(/empty/)
  })

  it('deletes a comment: the body goes, and the comment keeps its place', async () => {
    const { comments, feed, clock } = setup()
    await comments.create({ target: note, author: ana, body: 'A secret', mentions: ['u2'] })
    clock.tick(1_000)
    await expect(comments.remove('c1', ben)).rejects.toThrow(/author/)
    const deleted = await comments.remove('c1', ana)
    expect(deleted.attributes).toMatchObject({
      body: '',
      mentions: [],
      deletedAt: '2026-12-11T09:00:01.000Z',
    })
    expect(feed.at(-1)?.comment).toEqual(deleted)
    await expect(comments.edit('c1', ana, 'Again')).rejects.toThrow(/deleted/)
  })

  it('lets a moderator change and delete the comment of another user', async () => {
    const { comments } = setup({ canModerate: user => user.id === 'u3' })
    await comments.create({ target: note, author: ana, body: 'First' })
    await expect(comments.remove('c1', ben)).rejects.toThrow(/author/)
    expect((await comments.remove('c1', cy)).attributes.deletedAt).not.toBeNull()
  })

  it('resolves and opens a thread at its first comment', async () => {
    const { comments, clock } = setup()
    await comments.create({ target: note, author: ana, body: 'First' })
    await comments.create({ target: note, author: ben, body: 'Reply', parentId: 'c1' })
    clock.tick(5_000)
    const resolved = await comments.resolve('c1', ben)
    expect(resolved.attributes.resolvedAt).toBe('2026-12-11T09:00:05.000Z')
    expect((await comments.reopen('c1', ana)).attributes.resolvedAt).toBeNull()
    await expect(comments.resolve('c2', ana)).rejects.toThrow(/first comment/)
  })

  it('notifies the users that a comment mentions, and the author of the thread of a reply', async () => {
    const { comments, notified } = setup()
    await comments.create({
      target: note,
      author: ana,
      body: 'Hi @Ben',
      mentions: ['u2', 'u1', 'u2'],
    })
    expect(notified).toEqual([
      {
        userId: 'u2',
        payload: {
          verb: 'mentioned',
          actor: { type: 'user', id: 'u1' },
          target: note,
          attributes: { body: 'Hi @Ben', commentId: 'c1', actorName: 'Ana' },
        },
      },
    ])
    notified.length = 0
    await comments.create({
      target: note,
      author: cy,
      body: 'Yes @Ben',
      parentId: 'c1',
      mentions: ['u2'],
    })
    expect(notified.map(n => [n.userId, n.payload.verb])).toEqual([
      ['u2', 'mentioned'],
      ['u1', 'replied'],
    ])
    notified.length = 0
    // No notification to the user that wrote the reply.
    await comments.create({ target: note, author: ana, body: 'Me again', parentId: 'c1' })
    expect(notified).toEqual([])
  })

  it('sends no notification when the host turns them off', async () => {
    const { comments, notified } = setup({ notify: false })
    await comments.create({ target: note, author: ana, body: 'Hi', mentions: ['u2'] })
    expect(notified).toEqual([])
  })

  it('gives the comments of a record to a member that joins its room, the oldest first', async () => {
    const { comments, snapshot, clock, providers } = setup()
    await comments.create({ target: note, author: ana, body: 'One' })
    clock.tick(1_000)
    await comments.create({ target: note, author: ben, body: 'Two' })
    await comments.create({ target: { type: 'note', id: '2' }, author: ben, body: 'Other' })
    expect((await snapshot('comments:note:1')).map(c => c.attributes.body)).toEqual(['One', 'Two'])
    expect(await snapshot('comments:note:9')).toEqual([])
    expect(await snapshot('notes')).toEqual([])
    comments.stop()
    expect(providers).toEqual([])
  })

  it('uses a store that the processes share', async () => {
    const store = new MemoryCommentStore()
    const one = setup({ store })
    const two = setup({ store, id: () => 'other' })
    await one.comments.create({ target: note, author: ana, body: 'One' })
    expect((await two.comments.list(note)).map(c => c.id)).toEqual(['c1'])
    expect((await two.comments.edit('c1', ana, 'Changed')).attributes.body).toBe('Changed')
  })
})

describe('the HTTP endpoint of recordComments', () => {
  it('writes, changes, resolves and deletes a comment for the user of the token', async () => {
    const { post } = setup()
    const created = await post('u1', { action: 'create', target: note, body: 'First' })
    expect(created.status).toBe(200)
    expect(created.headers.get('content-type')).toBe('application/vnd.api+json')
    expect(await created.json()).toEqual({ data: commentOf('c1', ana, 'First') })
    const reply = await post('u2', { action: 'create', target: note, body: 'Re', parentId: 'c1' })
    expect(((await reply.json()) as { data: CommentResource }).data.id).toBe('c2')
    const edited = await post('u1', { action: 'edit', id: 'c1', body: 'Second' })
    expect(((await edited.json()) as { data: CommentResource }).data.attributes.body).toBe('Second')
    expect((await post('u2', { action: 'resolve', id: 'c1' })).status).toBe(200)
    expect((await post('u2', { action: 'reopen', id: 'c1' })).status).toBe(200)
    const deleted = await post('u1', { action: 'delete', id: 'c1' })
    expect(((await deleted.json()) as { data: CommentResource }).data.attributes.body).toBe('')
  })

  it('answers 403 to a user that is not the author, and 404 for no comment', async () => {
    const { post } = setup()
    await post('u1', { action: 'create', target: note, body: 'First' })
    const refused = await post('u2', { action: 'edit', id: 'c1', body: 'Mine' })
    expect(refused.status).toBe(403)
    expect(await refused.json()).toEqual({
      errors: [{ status: '403', title: 'Only the author can change this comment' }],
    })
    expect((await post('u2', { action: 'delete', id: 'c1' })).status).toBe(403)
    expect((await post('u1', { action: 'edit', id: 'none', body: 'x' })).status).toBe(404)
  })

  it('refuses a request with no user, and a user that cannot write to the comment room', async () => {
    const { post } = setup({}, ['u2:comments:note:1:write'])
    expect((await post(null, { action: 'create', target: note, body: 'x' })).status).toBe(401)
    expect((await post('bad', { action: 'create', target: note, body: 'x' })).status).toBe(401)
    expect((await post('u2', { action: 'create', target: note, body: 'x' })).status).toBe(403)
    expect((await post('u1', { action: 'create', target: note, body: 'x' })).status).toBe(200)
    // The room of a comment is the room of its record, also for a change.
    expect((await post('u2', { action: 'resolve', id: 'c1' })).status).toBe(403)
  })

  it('refuses a request that is not valid', async () => {
    const { post, comments } = setup()
    expect((await post('u1', '{')).status).toBe(400)
    expect((await post('u1', { action: 'shout', target: note, body: 'x' })).status).toBe(400)
    expect(
      (await post('u1', { action: 'create', target: { type: 'note' }, body: 'x' })).status,
    ).toBe(400)
    expect((await post('u1', { action: 'create', target: note })).status).toBe(400)
    expect(
      (await post('u1', { action: 'create', target: note, body: 'x', mentions: 'u2' })).status,
    ).toBe(400)
    expect((await post('u1', { action: 'edit', body: 'x' })).status).toBe(400)
    expect((await post('u1', { action: 'create', target: note, body: '  ' })).status).toBe(422)
    expect(
      (await post('u1', { action: 'create', target: note, body: 'x'.repeat(50_000) })).status,
    ).toBe(413)
    expect(
      (await post('u1', { action: 'create', target: note, body: 'x', parentId: 'none' })).status,
    ).toBe(422)
    const get = await comments.fetch(new Request('https://app.test/dovetail/comments'))
    expect(get.status).toBe(405)
  })
})

describe('recordComments with OpenTelemetry', () => {
  it('keeps the trace of the request on the comment, and makes a span for each action', async () => {
    const spans: { name: string; attributes: Record<string, unknown>; ended: boolean }[] = []
    const otel: OtelApi = {
      SpanStatusCode: { ERROR: 2 },
      context: { active: () => ({ traceparent: '00-aaaa-bbbb-01' }) },
      propagation: {
        inject(context, carrier) {
          carrier['traceparent'] = (context as { traceparent: string }).traceparent
        },
        extract: () => ({}),
      },
      trace: {
        getTracer: () => ({
          startActiveSpan(name, options, _context, run) {
            const span = { name, attributes: { ...options.attributes }, ended: false }
            spans.push(span)
            return run({
              setAttribute: (key, value) => void (span.attributes[key] = value),
              recordException: () => undefined,
              setStatus: () => undefined,
              end: () => void (span.ended = true),
            })
          },
        }),
      },
    }
    const { comments } = setup({ otel })
    const comment = await comments.create({ target: note, author: ana, body: 'A secret' })
    expect(comment.attributes.traceparent).toBe('00-aaaa-bbbb-01')
    await comments.remove('c1', ana)
    // A span has ids only: no body.
    expect(spans).toEqual([
      {
        name: 'comment create',
        attributes: { 'dovetail.comment.id': 'c1', 'dovetail.comment.target': 'note:1' },
        ended: true,
      },
      {
        name: 'comment delete',
        attributes: { 'dovetail.comment.id': 'c1', 'dovetail.comment.target': 'note:1' },
        ended: true,
      },
    ])
  })
})
