import { describe, expect, it } from 'vitest'
import type { Connection } from '@dovetail-ts/core'
import type { CommentResource, FeedMessage, StoreOp } from '@dovetail-ts/protocol'
import { LiveComments, mentionsIn } from '../src/comments.ts'

/** The part of a connection that `LiveComments` uses. A test sends the feeds. */
class Feeds {
  feeds = new Map<string, Set<(message: FeedMessage) => void>>()
  held: string[] = []

  onFeed(room: string, listener: (message: FeedMessage) => void): () => void {
    const set = this.feeds.get(room) ?? new Set()
    this.feeds.set(room, set.add(listener))
    return () => set.delete(listener)
  }

  retain(room: string): () => void {
    this.held.push(room)
    return () => void this.held.splice(this.held.indexOf(room), 1)
  }

  send(room: string, ...ops: StoreOp[]): void {
    for (const listener of this.feeds.get(room) ?? [])
      listener({ type: 'feed', room, cursor: 'c1', ops })
  }
}

const note = { type: 'note', id: '1' }
const room = 'comments:note:1'

function commentOf(
  id: string,
  author: string,
  body: string,
  more: Partial<CommentResource['attributes']> & { parent?: string } = {},
): CommentResource {
  const { parent, ...attributes } = more
  return {
    type: 'comment',
    id,
    attributes: {
      body,
      createdAt: '2026-12-11T09:00:00.000Z',
      editedAt: null,
      deletedAt: null,
      resolvedAt: null,
      authorName: author.toUpperCase(),
      mentions: [],
      traceparent: null,
      ...attributes,
    },
    relationships: {
      author: { data: { type: 'user', id: author } },
      target: { data: note },
      parent: { data: parent ? { type: 'comment', id: parent } : null },
    },
  }
}

const upsert = (...comments: CommentResource[]): StoreOp => ({
  op: 'upsert',
  document: { data: comments.length === 1 ? comments[0]! : comments },
})

/** A comment endpoint that answers as the server does. */
function setup(userId = 'u1') {
  const feeds = new Feeds()
  const requests: { body: Record<string, unknown>; authorization: string | null }[] = []
  const server = { status: 0, title: 'No', next: 1 }
  const fetch = (url: string, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(init?.body as string) as Record<string, unknown>
    expect(url).toBe('/dovetail/comments')
    expect(init?.method).toBe('POST')
    requests.push({ body, authorization: new Headers(init?.headers).get('authorization') })
    const answer = (status: number, data: unknown) =>
      Promise.resolve(new Response(JSON.stringify(data), { status }))
    if (server.status) return answer(server.status, { errors: [{ title: server.title }] })
    if (body['action'] === 'create')
      return answer(200, {
        data: commentOf(`c${server.next++}`, userId, body['body'] as string, {
          ...(typeof body['parentId'] === 'string' ? { parent: body['parentId'] } : {}),
          mentions: (body['mentions'] as string[] | undefined) ?? [],
        }),
      })
    return answer(200, {
      data: commentOf(body['id'] as string, userId, (body['body'] as string) ?? 'x', {
        ...(body['action'] === 'resolve' ? { resolvedAt: '2026-12-11T10:00:00.000Z' } : {}),
        ...(body['action'] === 'delete' ? { deletedAt: '2026-12-11T10:00:00.000Z' } : {}),
      }),
    })
  }
  const live = new LiveComments(feeds as unknown as Connection, note, {
    url: '/dovetail/comments',
    userId,
    fetch,
    getToken: () => 'secret',
  })
  return { feeds, requests, server, live }
}

describe('LiveComments', () => {
  it('joins the comment room, and shows the comments that the feed sends, the oldest first', () => {
    const { feeds, live } = setup()
    expect(feeds.held).toEqual([room])
    expect(live.comments).toEqual([])
    const late = commentOf('c2', 'u2', 'Two', { createdAt: '2026-12-11T09:05:00.000Z' })
    const early = commentOf('c1', 'u1', 'One')
    feeds.send(room, upsert(late, early))
    expect(live.comments.map(c => c.id)).toEqual(['c1', 'c2'])
    // The new state of a comment replaces the old one.
    feeds.send(
      room,
      upsert(commentOf('c1', 'u1', 'One!', { editedAt: '2026-12-11T09:09:00.000Z' })),
    )
    expect(live.comments.map(c => c.attributes.body)).toEqual(['One!', 'Two'])
    // A resource of another type, or of another record, changes nothing.
    feeds.send(room, { op: 'upsert', document: { data: { type: 'note', id: 'c9' } } })
    const other = commentOf('c8', 'u2', 'Other')
    other.relationships.target.data = { type: 'note', id: '2' }
    feeds.send(room, upsert(other))
    expect(live.comments).toHaveLength(2)
    feeds.send(room, { op: 'delete', ref: { type: 'comment', id: 'c2' } })
    expect(live.comments.map(c => c.id)).toEqual(['c1'])
  })

  it('groups the comments in threads, with the replies below the first comment', () => {
    const { feeds, live } = setup()
    feeds.send(
      room,
      upsert(
        commentOf('c1', 'u1', 'One'),
        commentOf('c2', 'u2', 'Two', { createdAt: '2026-12-11T09:01:00.000Z' }),
        commentOf('c3', 'u2', 'Re one', { parent: 'c1', createdAt: '2026-12-11T09:02:00.000Z' }),
        commentOf('c4', 'u1', 'Lost', { parent: 'none', createdAt: '2026-12-11T09:03:00.000Z' }),
        commentOf('c5', 'u1', '', {
          createdAt: '2026-12-11T09:04:00.000Z',
          deletedAt: '2026-12-11T09:05:00.000Z',
        }),
      ),
    )
    expect(live.threads.map(t => [t.root.id, t.replies.map(r => r.id)])).toEqual([
      ['c1', ['c3']],
      ['c2', []],
      // A reply whose first comment is not here is a thread of its own.
      ['c4', []],
      ['c5', []],
    ])
    // A deleted comment does not count.
    expect(live.count).toBe(4)
    expect(live.isMine(live.comments[0]!)).toBe(true)
    expect(live.isMine(live.comments[1]!)).toBe(false)
    feeds.send(room, upsert(commentOf('c6', 'u2', 'Hi @U1', { mentions: ['u1'] })))
    expect(live.comments.map(c => live.mentionsMe(c))).toContain(true)
    expect(live.mentionsMe(live.comments[0]!)).toBe(false)
  })

  it('writes a comment with the token of the user, and shows it before the feed sends it', async () => {
    const { live, requests } = setup()
    const made = await live.add('  Looks good  ', { mentions: ['u2'] })
    expect(made?.id).toBe('c1')
    expect(live.comments.map(c => c.attributes.body)).toEqual(['  Looks good  '])
    expect(requests).toEqual([
      {
        body: { action: 'create', target: note, body: '  Looks good  ', mentions: ['u2'] },
        authorization: 'Bearer secret',
      },
    ])
    await live.add('Yes', { parentId: 'c1' })
    expect(requests[1]?.body).toEqual({
      action: 'create',
      target: note,
      body: 'Yes',
      parentId: 'c1',
    })
    expect(live.threads[0]?.replies.map(r => r.id)).toEqual(['c2'])
  })

  it('changes, resolves, opens and deletes a comment', async () => {
    const { live, requests } = setup()
    await live.add('One')
    expect((await live.edit('c1', 'One!'))?.attributes.body).toBe('One!')
    expect(live.comments[0]?.attributes.body).toBe('One!')
    await live.resolve('c1')
    expect(live.comments[0]?.attributes.resolvedAt).not.toBeNull()
    await live.reopen('c1')
    expect(live.comments[0]?.attributes.resolvedAt).toBeNull()
    await live.remove('c1')
    expect(live.comments[0]?.attributes.deletedAt).not.toBeNull()
    expect(requests.slice(1).map(r => r.body)).toEqual([
      { action: 'edit', id: 'c1', body: 'One!' },
      { action: 'resolve', id: 'c1' },
      { action: 'reopen', id: 'c1' },
      { action: 'delete', id: 'c1' },
    ])
  })

  it('keeps the message of a request that the server refuses', async () => {
    const { live, server } = setup()
    server.status = 422
    server.title = 'The comment is empty'
    expect(await live.add(' ')).toBeUndefined()
    expect(live.error).toBe('The comment is empty')
    expect(live.pending).toBe(false)
    server.status = 500
    server.title = ''
    await live.add('x')
    expect(live.error).toBe('The server answered 500.')
    server.status = 0
    await live.add('x')
    expect(live.error).toBeNull()
  })

  it('leaves the room and takes no more comments after destroy', () => {
    const { feeds, live } = setup()
    live.destroy()
    expect(feeds.held).toEqual([])
    feeds.send(room, upsert(commentOf('c1', 'u1', 'One')))
    expect(live.comments).toEqual([])
  })
})

describe('mentionsIn', () => {
  const people = [
    { id: 'u1', name: 'Ana' },
    { id: 'u2', name: 'Ben Ito' },
    { id: 'u3', name: 'Benedict' },
  ]

  it('gives the ids of the people that a body names with @', () => {
    expect(mentionsIn('Hi @Ana and @ben ito!', people)).toEqual(['u1', 'u2'])
    expect(mentionsIn('@Benedict, see this. @Benedict?', people)).toEqual(['u3'])
    expect(mentionsIn('ana@example.com and @Anabel', people)).toEqual([])
    expect(mentionsIn('No names', people)).toEqual([])
  })
})
