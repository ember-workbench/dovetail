import { describe, expect, it } from 'vitest'
import type { JsonApiDocument, LockResource, ResourceIdentifier } from '@dovetail-ts/protocol'
import { FakeClock } from '../../test-support/src/index.ts'
import { MemoryLockStore, recordLocks } from '../src/index.ts'
import type { OtelApi, RecordLocksOptions, SnapshotProvider } from '../src/index.ts'

const START = Date.parse('2026-12-11T09:00:00.000Z')
const note = { type: 'note', id: '1' }
const ana = { id: 'u1', name: 'Ana' }
const ben = { id: 'u2', name: 'Ben' }
type Person = typeof ana

/** A server that keeps each publish and each remove. Tokens are user ids. */
function setup(options: RecordLocksOptions<Person> = {}, forbidden: string[] = []) {
  const clock = new FakeClock(START)
  const feed: (
    { room: string; lock: LockResource } | { room: string; removed: ResourceIdentifier }
  )[] = []
  const providers: SnapshotProvider<Person>[] = []
  const server = {
    publish(room: string, document: JsonApiDocument) {
      feed.push({ room, lock: structuredClone(document.data as LockResource) })
      return 'c1'
    },
    remove(room: string, ref: ResourceIdentifier) {
      feed.push({ room, removed: ref })
      return 'c1'
    },
    snapshot(provider: SnapshotProvider<Person>) {
      providers.push(provider)
      return () => void providers.splice(providers.indexOf(provider), 1)
    },
    authenticate: (token: string | undefined) =>
      Promise.resolve(token === 'u1' ? ana : token === 'u2' ? ben : null),
    allows: (user: Person | null, room: string, action: 'join' | 'write') =>
      Promise.resolve(!forbidden.includes(`${user?.id}:${room}:${action}`)),
  }
  const locks = recordLocks(server, { clock, ...options })
  const snapshot = async (room: string) =>
    (await Promise.all(providers.map(p => p(room, null)))).flatMap(d => d ?? []).map(d => d.data)
  const post = (token: string | null, body: unknown) =>
    locks.fetch(
      new Request('https://app.test/dovetail/locks', {
        method: 'POST',
        headers: token ? { authorization: `Bearer ${token}` } : {},
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
    )
  return { clock, feed, locks, snapshot, providers, post }
}

const lockOf = (holder: Person, attributes: Partial<LockResource['attributes']> = {}) => ({
  type: 'record-lock',
  id: 'note:1',
  attributes: {
    acquiredAt: '2026-12-11T09:00:00.000Z',
    expiresAt: '2026-12-11T09:00:30.000Z',
    ttl: 30_000,
    holderName: holder.name,
    traceparent: null,
    ...attributes,
  },
  relationships: {
    holder: { data: { type: 'user', id: holder.id } },
    target: { data: note },
  },
})

describe('recordLocks', () => {
  it('gives the lock of a free record, and sends it to the lock room', async () => {
    const { locks, feed } = setup()
    const result = await locks.acquire(note, ana)
    expect(result).toEqual({ ok: true, lock: lockOf(ana) })
    expect(feed).toEqual([{ room: 'lock:note:1', lock: lockOf(ana) }])
    expect(await locks.get(note)).toEqual(lockOf(ana))
    expect(await locks.heldBy(note, ana)).toBe(true)
    expect(await locks.heldBy(note, ben)).toBe(false)
  })

  it('refuses a second user, and tells who has the lock', async () => {
    const { locks, feed, clock } = setup()
    await locks.acquire(note, ana)
    clock.tick(10_000)
    const result = await locks.acquire(note, ben)
    expect(result).toEqual({ ok: false, lock: lockOf(ana, { ttl: 20_000 }) })
    expect(feed).toHaveLength(1)
  })

  it('renews the lock of its holder, and keeps the time of the start', async () => {
    const { locks, feed, clock } = setup()
    await locks.acquire(note, ana)
    clock.tick(10_000)
    const result = await locks.acquire(note, ana)
    expect(result).toEqual({
      ok: true,
      lock: lockOf(ana, { expiresAt: '2026-12-11T09:00:40.000Z' }),
    })
    expect(feed).toHaveLength(2)
  })

  it('lets the lock end when the holder does not renew it', async () => {
    const { locks, clock } = setup({ ttl: 5_000 })
    await locks.acquire(note, ana)
    clock.tick(4_999)
    expect(await locks.heldBy(note, ana)).toBe(true)
    clock.tick(1)
    expect(await locks.get(note)).toBeNull()
    expect(await locks.heldBy(note, ana)).toBe(false)
    const result = await locks.acquire(note, ben)
    expect(result.ok).toBe(true)
    expect(result.lock.attributes.acquiredAt).toBe('2026-12-11T09:00:05.000Z')
  })

  it('releases the lock of its holder only, and sends the remove', async () => {
    const { locks, feed } = setup()
    await locks.acquire(note, ana)
    expect(await locks.release(note, ben)).toBe(false)
    expect(await locks.get(note)).not.toBeNull()
    expect(await locks.release(note, ana)).toBe(true)
    expect(await locks.get(note)).toBeNull()
    expect(feed.at(-1)).toEqual({
      room: 'lock:note:1',
      removed: { type: 'record-lock', id: 'note:1' },
    })
    expect(await locks.release(note, ana)).toBe(false)
  })

  it('takes the lock from its holder', async () => {
    const { locks, feed, clock } = setup()
    await locks.acquire(note, ana)
    clock.tick(1_000)
    const result = await locks.takeOver(note, ben)
    const taken = lockOf(ben, {
      acquiredAt: '2026-12-11T09:00:01.000Z',
      expiresAt: '2026-12-11T09:00:31.000Z',
    })
    expect(result).toEqual({ ok: true, lock: taken })
    expect(feed.at(-1)).toEqual({ room: 'lock:note:1', lock: taken })
    expect(await locks.heldBy(note, ana)).toBe(false)
  })

  it('gives the lock to a member that joins the lock room', async () => {
    const { locks, snapshot, clock, providers } = setup()
    expect(await snapshot('lock:note:1')).toEqual([])
    await locks.acquire(note, ana)
    clock.tick(12_000)
    expect(await snapshot('lock:note:1')).toEqual([lockOf(ana, { ttl: 18_000 })])
    expect(await snapshot('lock:note:2')).toEqual([])
    expect(await snapshot('notes')).toEqual([])
    clock.tick(18_000)
    expect(await snapshot('lock:note:1')).toEqual([])
    locks.stop()
    expect(providers).toEqual([])
  })

  it('takes the name of the holder from the host', async () => {
    const { locks } = setup({ holderName: user => `${user.name} (${user.id})` })
    expect((await locks.acquire(note, ana)).lock.attributes.holderName).toBe('Ana (u1)')
    const plain = recordLocks<{ id: string }>(setupServer())
    expect((await plain.acquire(note, { id: 'u9' })).lock.attributes.holderName).toBeNull()
  })

  it('uses a store that the processes share', async () => {
    const store = new MemoryLockStore()
    const one = setup({ store })
    const two = setup({ store })
    await one.locks.acquire(note, ana)
    expect((await two.locks.acquire(note, ben)).ok).toBe(false)
    expect(await two.locks.heldBy(note, ana)).toBe(true)
  })
})

/** A server with no hooks, for a module with no options. */
function setupServer() {
  return {
    publish: () => 'c1',
    remove: () => 'c1',
    snapshot: () => () => undefined,
    authenticate: () => Promise.resolve(null),
    allows: () => Promise.resolve(true),
  }
}

describe('the HTTP endpoint of recordLocks', () => {
  it('takes, renews and releases a lock for the user of the token', async () => {
    const { post, locks } = setup()
    const taken = await post('u1', { action: 'acquire', target: note })
    expect(taken.status).toBe(200)
    expect(taken.headers.get('content-type')).toBe('application/vnd.api+json')
    expect(await taken.json()).toEqual({ data: lockOf(ana) })
    expect((await post('u1', { action: 'acquire', target: note })).status).toBe(200)
    const released = await post('u1', { action: 'release', target: note })
    expect(released.status).toBe(200)
    expect(await released.json()).toEqual({ data: null })
    expect(await locks.get(note)).toBeNull()
  })

  it('answers 409 with the lock when another user has it', async () => {
    const { post } = setup()
    await post('u1', { action: 'acquire', target: note })
    const refused = await post('u2', { action: 'acquire', target: note })
    expect(refused.status).toBe(409)
    expect(await refused.json()).toEqual({
      errors: [{ status: '409', code: 'locked', title: 'Another user has the lock' }],
      meta: { lock: lockOf(ana) },
    })
    // A release by a user that does not have the lock changes nothing.
    const release = await post('u2', { action: 'release', target: note })
    expect(release.status).toBe(409)
  })

  it('refuses a request with no user, and a user that cannot write to the lock room', async () => {
    const { post } = setup({}, ['u2:lock:note:1:write'])
    expect((await post(null, { action: 'acquire', target: note })).status).toBe(401)
    expect((await post('bad', { action: 'acquire', target: note })).status).toBe(401)
    expect((await post('u2', { action: 'acquire', target: note })).status).toBe(403)
    expect((await post('u1', { action: 'acquire', target: note })).status).toBe(200)
  })

  it('refuses a request that is not valid', async () => {
    const { post, locks } = setup()
    expect((await post('u1', '{')).status).toBe(400)
    expect((await post('u1', { action: 'steal', target: note })).status).toBe(400)
    expect((await post('u1', { action: 'acquire', target: { type: 'note' } })).status).toBe(400)
    expect((await post('u1', { action: 'acquire', target: { type: 'a:b', id: '1' } })).status).toBe(
      400,
    )
    expect(
      (await post('u1', { action: 'acquire', target: note, more: 'x'.repeat(5000) })).status,
    ).toBe(413)
    const get = await locks.fetch(new Request('https://app.test/dovetail/locks'))
    expect(get.status).toBe(405)
  })

  it('lets a user take the lock over only when the host says so', async () => {
    const closed = setup()
    await closed.post('u1', { action: 'acquire', target: note })
    expect((await closed.post('u2', { action: 'take-over', target: note })).status).toBe(403)
    const open = setup({ canTakeOver: (user, lock) => user.id === 'u2' && lock !== null })
    await open.post('u1', { action: 'acquire', target: note })
    const taken = await open.post('u2', { action: 'take-over', target: note })
    expect(taken.status).toBe(200)
    expect(((await taken.json()) as { data: LockResource }).data.relationships.holder.data.id).toBe(
      'u2',
    )
    // The first holder lost the lock: its renew is refused.
    expect((await open.post('u1', { action: 'acquire', target: note })).status).toBe(409)
  })
})

describe('recordLocks with OpenTelemetry', () => {
  function fakeOtel() {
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
    return { otel, spans }
  }

  it('keeps the trace of the request on the lock, and makes a span for each action', async () => {
    const { otel, spans } = fakeOtel()
    const { locks } = setup({ otel })
    const { lock } = await locks.acquire(note, ana)
    expect(lock.attributes.traceparent).toBe('00-aaaa-bbbb-01')
    await locks.acquire(note, ben)
    await locks.release(note, ana)
    expect(spans).toEqual([
      {
        name: 'lock acquire',
        attributes: { 'dovetail.lock.id': 'note:1', 'dovetail.lock.outcome': 'acquired' },
        ended: true,
      },
      {
        name: 'lock acquire',
        attributes: { 'dovetail.lock.id': 'note:1', 'dovetail.lock.outcome': 'locked' },
        ended: true,
      },
      {
        name: 'lock release',
        attributes: { 'dovetail.lock.id': 'note:1', 'dovetail.lock.outcome': 'released' },
        ended: true,
      },
    ])
  })
})
