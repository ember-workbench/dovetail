import { describe, expect, it } from 'vitest'
import type { Connection, PresenceState } from '@dovetail-ts/core'
import type { FeedMessage, LockResource, StoreOp } from '@dovetail-ts/protocol'
import { LiveLock, fieldPeople } from '../src/locks.ts'

/** The part of a connection that `LiveLock` uses. A test sends the feeds. */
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

/** Timers that a test runs by hand. */
class Timers {
  now = 0
  #next = 1
  #timers = new Map<number, { at: number; run: () => void }>()

  setTimeout(run: () => void, ms: number): number {
    this.#timers.set(this.#next, { at: this.now + ms, run })
    return this.#next++
  }

  clearTimeout(id: unknown): void {
    this.#timers.delete(id as number)
  }

  async tick(ms: number): Promise<void> {
    this.now += ms
    for (const [id, timer] of [...this.#timers]) {
      if (timer.at > this.now) continue
      this.#timers.delete(id)
      timer.run()
    }
    // The work of a timer has promises.
    for (let turn = 0; turn < 10; turn++) await Promise.resolve()
  }
}

const note = { type: 'note', id: '1' }

function lockOf(holder: string, name: string | null = holder.toUpperCase(), ttl = 30_000) {
  return {
    type: 'record-lock',
    id: 'note:1',
    attributes: {
      acquiredAt: '2026-12-11T09:00:00.000Z',
      expiresAt: '2026-12-11T09:00:30.000Z',
      ttl,
      holderName: name,
      traceparent: null,
    },
    relationships: {
      holder: { data: { type: 'user', id: holder } },
      target: { data: note },
    },
  } satisfies LockResource as LockResource
}

const upsert = (lock: LockResource): StoreOp => ({ op: 'upsert', document: { data: lock } })

/** A lock endpoint with one lock, as the server has it. */
function setup(userId = 'u1') {
  const feeds = new Feeds()
  const timers = new Timers()
  const requests: { action: string; authorization: string | null; keepalive: boolean }[] = []
  const server = { lock: null as LockResource | null, status: 0, canTakeOver: false }
  const fetch = (url: string, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(init?.body as string) as { action: string; target: unknown }
    expect(url).toBe('/dovetail/locks')
    expect(init?.method).toBe('POST')
    expect(body.target).toEqual(note)
    requests.push({
      action: body.action,
      authorization: new Headers(init?.headers).get('authorization'),
      keepalive: init?.keepalive === true,
    })
    // `Response.json()` reads a stream, and the end of that read depends on the load of the
    // machine. This body is ready at once, so `Timers.tick` always waits for the whole answer.
    const answer = (status: number, data: unknown) => {
      const response = new Response(null, { status })
      response.json = () => Promise.resolve(structuredClone(data))
      return Promise.resolve(response)
    }
    if (server.status) return answer(server.status, { errors: [{ title: 'No' }] })
    const holder = server.lock?.relationships.holder.data.id
    if (body.action === 'release') {
      if (holder === userId) server.lock = null
      return answer(200, { data: null })
    }
    if (body.action === 'take-over' && !server.canTakeOver) return answer(403, { errors: [] })
    if (holder && holder !== userId && body.action === 'acquire')
      return answer(409, { errors: [{ code: 'locked' }], meta: { lock: server.lock } })
    server.lock = lockOf(userId)
    return answer(200, { data: server.lock })
  }
  const live = new LiveLock(feeds as unknown as Connection, note, {
    url: '/dovetail/locks',
    userId,
    fetch,
    getToken: () => 'secret',
    clock: timers,
  })
  return { feeds, timers, requests, server, live }
}

describe('LiveLock', () => {
  it('joins the lock room, and shows the lock that the feed sends', () => {
    const { feeds, live } = setup()
    expect(feeds.held).toEqual(['lock:note:1'])
    expect(live.state).toBe('free')
    expect(live.holderName).toBeNull()
    feeds.send('lock:note:1', upsert(lockOf('u2', 'Ben')))
    expect(live.state).toBe('theirs')
    expect(live.holderName).toBe('Ben')
    expect(live.isMine).toBe(false)
    feeds.send('lock:note:1', { op: 'delete', ref: { type: 'record-lock', id: 'note:1' } })
    expect(live.state).toBe('free')
    // A resource of another type, or of another record, changes nothing.
    feeds.send('lock:note:1', upsert({ ...lockOf('u2'), id: 'note:2' }))
    feeds.send('lock:note:1', { op: 'upsert', document: { data: { type: 'note', id: 'note:1' } } })
    expect(live.state).toBe('free')
  })

  it('takes the lock with the token of the user', async () => {
    const { live, requests } = setup()
    expect(await live.acquire()).toBe(true)
    expect(live.state).toBe('mine')
    expect(live.isMine).toBe(true)
    expect(requests).toEqual([
      { action: 'acquire', authorization: 'Bearer secret', keepalive: false },
    ])
  })

  it('shows the holder when another user has the lock', async () => {
    const { live, server } = setup()
    server.lock = lockOf('u2', 'Ben')
    expect(await live.acquire()).toBe(false)
    expect(live.state).toBe('theirs')
    expect(live.holderName).toBe('Ben')
    expect(live.error).toBeNull()
  })

  it('renews its lock before the lock ends, and stops after a release', async () => {
    const { live, requests, timers } = setup()
    await live.acquire()
    await timers.tick(9_999)
    expect(requests).toHaveLength(1)
    await timers.tick(1)
    expect(requests.map(r => r.action)).toEqual(['acquire', 'acquire'])
    await timers.tick(10_000)
    expect(requests).toHaveLength(3)
    await live.release()
    expect(live.state).toBe('free')
    expect(requests.at(-1)?.action).toBe('release')
    await timers.tick(60_000)
    expect(requests).toHaveLength(4)
  })

  it('lets the lock of another user end when no renew comes', async () => {
    const { feeds, live, timers } = setup()
    feeds.send('lock:note:1', upsert(lockOf('u2', 'Ben', 5_000)))
    await timers.tick(4_000)
    feeds.send('lock:note:1', upsert(lockOf('u2', 'Ben', 5_000)))
    await timers.tick(6_999)
    expect(live.state).toBe('theirs')
    // The lock ends 2 s after its time, so a late renew does not make the lock flicker.
    await timers.tick(1)
    expect(live.state).toBe('free')
  })

  it('tells when another user took the lock over', async () => {
    const { feeds, live, requests, server, timers } = setup()
    await live.acquire()
    feeds.send('lock:note:1', upsert(lockOf('u2', 'Ben')))
    expect(live.state).toBe('theirs')
    expect(live.lostTo).toBe('Ben')
    // It does not renew a lock that it lost.
    await timers.tick(30_000)
    expect(requests).toHaveLength(1)
    server.lock = lockOf('u2', 'Ben')
    await live.acquire()
    expect(live.lostTo).toBe('Ben')
    // The news ends when the user has the lock again.
    server.lock = null
    await live.acquire()
    expect(live.lostTo).toBeNull()
  })

  it('tells when a renew finds the lock with another user', async () => {
    const { live, server, timers } = setup()
    await live.acquire()
    server.lock = lockOf('u2', null)
    await timers.tick(10_000)
    expect(live.state).toBe('theirs')
    expect(live.lostTo).toBe('')
  })

  it('takes the lock over when the server lets it', async () => {
    const { live, server } = setup()
    server.lock = lockOf('u2', 'Ben')
    expect(await live.takeOver()).toBe(false)
    expect(live.error).toBe('The server answered 403.')
    server.canTakeOver = true
    expect(await live.takeOver()).toBe(true)
    expect(live.state).toBe('mine')
    expect(live.error).toBeNull()
  })

  it('keeps the error of a request that failed', async () => {
    const { live, server } = setup()
    server.status = 500
    expect(await live.acquire()).toBe(false)
    expect(live.error).toBe('The server answered 500.')
    expect(live.state).toBe('free')
    server.status = 0
    expect(await live.acquire()).toBe(true)
    expect(live.error).toBeNull()
  })

  it('is pending while a request is in progress', async () => {
    const { live } = setup()
    const done = live.acquire()
    expect(live.pending).toBe(true)
    await done
    expect(live.pending).toBe(false)
  })

  it('gives its lock back when it is destroyed, and leaves the room', async () => {
    const { feeds, live, requests, timers } = setup()
    await live.acquire()
    live.destroy()
    await timers.tick(0)
    expect(requests.at(-1)).toEqual({
      action: 'release',
      authorization: 'Bearer secret',
      keepalive: true,
    })
    expect(feeds.held).toEqual([])
    await timers.tick(60_000)
    expect(requests).toHaveLength(2)
  })

  it('sends no request on destroy when it has no lock', () => {
    const { live, requests } = setup()
    live.destroy()
    expect(requests).toEqual([])
  })
})

describe('fieldPeople', () => {
  const user = (id: string, name: string) => ({ id, name, color: '#f00' })
  const presence = (id: string, name: string, extra: Record<string, string>) => ({
    user: user(id, name),
    status: 'online' as const,
    typing: false,
    pointer: null,
    extra,
  })
  const state: PresenceState = {
    self: presence('u1', 'Ana', { field: 'title' }),
    peers: [
      { ...presence('u2', 'Ben', { field: 'title' }), clientId: 'a' },
      { ...presence('u2', 'Ben', { field: 'title' }), clientId: 'b' },
      { ...presence('u3', 'Cy', { field: 'body' }), clientId: 'c' },
      { ...presence('u4', 'Di', {}), clientId: 'd' },
      { ...presence('u1', 'Ana', { field: 'title' }), clientId: 'e' },
    ],
  }

  it('gives the other users that are in a field, each one time', () => {
    expect(fieldPeople(state, 'title').map(person => person.name)).toEqual(['Ben'])
    expect(fieldPeople(state, 'body').map(person => person.id)).toEqual(['u3'])
    expect(fieldPeople(state, 'due')).toEqual([])
  })
})
