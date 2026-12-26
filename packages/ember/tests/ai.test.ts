import { describe, expect, it } from 'vitest'
import type { Connection } from '@dovetail-ts/core'
import type {
  AiResponseAttributes,
  AiResponseResource,
  FeedMessage,
  StoreOp,
} from '@dovetail-ts/protocol'
import { LiveAiResponses } from '../src/ai.ts'
import type { LiveAiResponsesOptions } from '../src/ai.ts'

/** The part of a connection that `LiveAiResponses` uses. A test sends the feeds and the resets. */
class Feeds {
  feeds = new Map<string, Set<(message: FeedMessage) => void>>()
  resets = new Map<string, Set<() => void>>()
  held: string[] = []

  onFeed(room: string, listener: (message: FeedMessage) => void): () => void {
    const set = this.feeds.get(room) ?? new Set()
    this.feeds.set(room, set.add(listener))
    return () => set.delete(listener)
  }

  onReset(room: string, listener: () => void): () => void {
    const set = this.resets.get(room) ?? new Set()
    this.resets.set(room, set.add(listener))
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

  reset(room: string): void {
    for (const listener of this.resets.get(room) ?? []) listener()
  }
}

const minute = (m: number) => new Date(Date.UTC(2026, 11, 11, 9, m)).toISOString()

function resource(id: string, attributes: Partial<AiResponseAttributes> = {}): AiResponseResource {
  return {
    type: 'ai-response',
    id,
    attributes: {
      state: 'streaming',
      seq: 0,
      text: '',
      delta: null,
      model: 'm1',
      startedAt: minute(0),
      finishedAt: null,
      error: null,
      stopReason: null,
      usage: null,
      metadata: {},
      traceparent: null,
      ...attributes,
    },
    relationships: { requester: { data: { type: 'user', id: 'u1' } } },
  }
}

const whole = (id: string, seq: number, text: string, more: Partial<AiResponseAttributes> = {}) =>
  ({ op: 'upsert', document: { data: resource(id, { seq, text, ...more }) } }) satisfies StoreOp
const part = (id: string, seq: number, delta: string, more: Partial<AiResponseAttributes> = {}) =>
  ({
    op: 'upsert',
    document: { data: resource(id, { seq, text: null, delta, ...more }) },
  }) satisfies StoreOp

function world(rooms: string | string[], options: LiveAiResponsesOptions = {}) {
  const feeds = new Feeds()
  const live = new LiveAiResponses(feeds as unknown as Connection, rooms, options)
  return { feeds, live }
}

const texts = (live: LiveAiResponses) => live.responses.map(found => found.attributes.text)

describe('LiveAiResponses', () => {
  it('joins its rooms, and leaves them on destroy', () => {
    const { feeds, live } = world(['chat:7', 'chat:8'])
    expect(feeds.held).toEqual(['chat:7', 'chat:8'])
    live.destroy()
    expect(feeds.held).toEqual([])
  })

  it('adds the new text of each message to the whole text', () => {
    const { feeds, live } = world('chat:7')
    feeds.send('chat:7', whole('r1', 0, ''))
    feeds.send('chat:7', part('r1', 1, 'Hel'))
    feeds.send('chat:7', part('r1', 2, 'lo'))
    expect(texts(live)).toEqual(['Hello'])
    expect(live.responses[0]?.attributes).toMatchObject({ seq: 2, delta: null })
    expect(live.streaming.map(found => found.id)).toEqual(['r1'])
    feeds.send('chat:7', whole('r1', 3, 'Hello!', { state: 'done', finishedAt: minute(1) }))
    expect(texts(live)).toEqual(['Hello!'])
    expect(live.streaming).toEqual([])
    expect(live.get('r1')?.attributes.state).toBe('done')
  })

  it('keeps a message that comes too early until the messages between come', () => {
    const { feeds, live } = world('chat:7')
    feeds.send('chat:7', whole('r1', 0, ''))
    feeds.send('chat:7', part('r1', 3, '!'))
    feeds.send('chat:7', part('r1', 2, 'lo'))
    expect(texts(live)).toEqual([''])
    feeds.send('chat:7', part('r1', 1, 'Hel'))
    expect(texts(live)).toEqual(['Hello!'])
    // An old message changes nothing.
    feeds.send('chat:7', part('r1', 2, 'lo'))
    expect(texts(live)).toEqual(['Hello!'])
  })

  it('takes the whole text when it joins in the middle of a response', () => {
    const { feeds, live } = world('chat:7')
    feeds.send('chat:7', part('r1', 5, ' Ana'))
    expect(live.responses).toEqual([])
    feeds.send('chat:7', whole('r1', 4, 'Hello,'))
    expect(texts(live)).toEqual(['Hello, Ana'])
    // The whole text drops the early messages that it has already.
    feeds.send('chat:7', part('r1', 8, '?'))
    feeds.send('chat:7', whole('r1', 9, 'Hello, Ana!', { state: 'done' }))
    expect(texts(live)).toEqual(['Hello, Ana!'])
  })

  it('has the responses in the order of their starts', () => {
    const { feeds, live } = world(['chat:7', 'chat:8'])
    feeds.send('chat:8', whole('r2', 0, 'B', { startedAt: minute(2) }))
    feeds.send('chat:7', whole('r1', 0, 'A', { startedAt: minute(1) }))
    expect(texts(live)).toEqual(['A', 'B'])
  })

  it('ignores a resource that is not a response', () => {
    const { feeds, live } = world('chat:7')
    feeds.send('chat:7', {
      op: 'upsert',
      document: { data: { type: 'note', id: 'n1', attributes: { text: 'x', seq: 0 } } },
    })
    expect(live.responses).toEqual([])
  })

  it('removes a deleted response, and the responses of a room after a reset', () => {
    const { feeds, live } = world(['chat:7', 'chat:8'])
    feeds.send('chat:7', whole('r1', 0, 'A'), whole('r3', 0, 'C', { startedAt: minute(3) }))
    feeds.send('chat:8', whole('r2', 0, 'B', { startedAt: minute(2) }))
    feeds.send('chat:7', { op: 'delete', ref: { type: 'ai-response', id: 'r1' } })
    expect(texts(live)).toEqual(['B', 'C'])
    feeds.reset('chat:7')
    expect(texts(live)).toEqual(['B'])
  })

  it('tells a listener when a response that was in work here finishes', () => {
    const { feeds, live } = world('chat:7')
    const finished: string[] = []
    const stop = live.onFinish(found => finished.push(`${found.id}:${found.attributes.state}`))
    feeds.send('chat:7', whole('r0', 4, 'Old', { state: 'done' }))
    feeds.send('chat:7', whole('r1', 0, ''))
    feeds.send('chat:7', part('r1', 1, 'Hel'))
    expect(finished).toEqual([])
    feeds.send('chat:7', whole('r1', 2, 'Hel', { state: 'cancelled' }))
    expect(finished).toEqual(['r1:cancelled'])
    stop()
    feeds.send('chat:7', whole('r2', 0, ''), whole('r2', 1, 'x', { state: 'failed' }))
    expect(finished).toEqual(['r1:cancelled'])
  })

  it('forgets a response that the user dismisses', () => {
    const { feeds, live } = world('chat:7')
    feeds.send('chat:7', whole('r1', 3, 'Hello', { state: 'done' }))
    live.dismiss('r1')
    expect(live.responses).toEqual([])
  })
})

describe('LiveAiResponses.cancel', () => {
  function server(status: number, body: unknown) {
    const requests: { url: string; init: RequestInit | undefined }[] = []
    const fetch = (url: string, init?: RequestInit) => {
      requests.push({ url, init })
      return Promise.resolve(new Response(JSON.stringify(body), { status }))
    }
    return { requests, fetch }
  }

  it('asks the server to stop the response, with the token of the user', async () => {
    const stopped = resource('r1', { seq: 2, text: 'Hel', state: 'cancelled' })
    const { requests, fetch } = server(200, { data: stopped })
    const { feeds, live } = world('chat:7', { url: '/dovetail/ai', fetch, getToken: () => 't1' })
    feeds.send('chat:7', whole('r1', 0, ''), part('r1', 1, 'Hel'))
    expect(live.canCancel).toBe(true)
    await expect(live.cancel('r1')).resolves.toBe(true)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.url).toBe('/dovetail/ai')
    expect(requests[0]?.init?.method).toBe('POST')
    expect(requests[0]?.init?.headers).toMatchObject({ authorization: 'Bearer t1' })
    expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({ action: 'cancel', id: 'r1' })
    // The answer shows the end when the feed is late.
    expect(live.get('r1')?.attributes).toMatchObject({ state: 'cancelled', text: 'Hel' })
    expect(live.error).toBeNull()
  })

  it('keeps the message of a request that the server refuses', async () => {
    const { fetch } = server(403, { errors: [{ status: '403', title: 'Forbidden' }] })
    const { feeds, live } = world('chat:7', { url: '/dovetail/ai', fetch })
    feeds.send('chat:7', whole('r1', 0, ''))
    await expect(live.cancel('r1')).resolves.toBe(false)
    expect(live.error).toBe('Forbidden')
    expect(live.get('r1')?.attributes.state).toBe('streaming')
  })

  it('cannot cancel with no URL', async () => {
    const { live } = world('chat:7')
    expect(live.canCancel).toBe(false)
    await expect(live.cancel('r1')).resolves.toBe(false)
    expect(live.error).toMatch(/ai\.url/)
  })
})
