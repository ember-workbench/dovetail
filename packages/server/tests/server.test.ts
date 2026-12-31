import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ClientTransport, ServerMessage } from '@dovetail-ts/protocol'
import { FakeClock, FakeHub } from '../../test-support/src/index.ts'
import { MemoryDocPersistence, TextSocket, createDovetailServer } from '../src/index.ts'
import type { DovetailServer, DovetailServerOptions } from '../src/index.ts'

/** A client of the fake hub that keeps each message in a queue. */
async function client(hub: FakeHub) {
  const transport: ClientTransport = hub.connect()
  const inbox: ServerMessage[] = []
  const waiters: ((m: ServerMessage) => void)[] = []
  transport.onMessage(m => {
    const waiter = waiters.shift()
    if (waiter) waiter(m)
    else inbox.push(m)
  })
  await transport.open()
  return {
    transport,
    send: transport.send.bind(transport),
    next: () =>
      new Promise<ServerMessage>((resolve, reject) => {
        const m = inbox.shift()
        if (m) return resolve(m)
        waiters.push(resolve)
        setTimeout(() => reject(new Error('no message')), 500)
      }),
    /** True when no message arrives in a short time. */
    quiet: async () => {
      await new Promise(r => setTimeout(r, 30))
      return inbox.length === 0
    },
  }
}

let server: DovetailServer | undefined
afterEach(() => server?.close())

function setup(options: DovetailServerOptions = {}) {
  const hub = new FakeHub()
  server = createDovetailServer({
    authenticate: token => (token === 'bad' ? null : { id: token ?? 'anonymous' }),
    // The time 0, so the cursors of a new room start at c1.
    clock: { now: () => 0, setTimeout, clearTimeout },
    onWarning: () => {},
    ...options,
  })
  const s = server
  hub.onConnection(peer => s.accept(peer))
  return { hub, server: s }
}

async function joined(hub: FakeHub, room: string, token = 'guest') {
  const c = await client(hub)
  c.send({ type: 'hello', versions: [1], token })
  const welcome = await c.next()
  c.send({ type: 'join', id: 'j', room })
  await c.next()
  return { ...c, session: welcome.type === 'welcome' ? welcome.session : '' }
}

const note = (title: string) => ({
  op: 'upsert' as const,
  document: { data: { type: 'note', id: '1', attributes: { title } } },
})

describe('hello', () => {
  it('answers with welcome, the version, a session and the user', async () => {
    const { hub } = setup()
    const c = await client(hub)
    c.send({ type: 'hello', versions: [1], token: 'u1' })
    expect(await c.next()).toMatchObject({ type: 'welcome', version: 1, user: { id: 'u1' } })
  })

  it('refuses a bad token, and the error does not show the token', async () => {
    const { hub } = setup()
    const c = await client(hub)
    c.send({ type: 'hello', versions: [1], token: 'bad' })
    const error = await c.next()
    expect(error).toMatchObject({ type: 'error', code: 'unauthorized' })
    expect(JSON.stringify(error)).not.toContain('bad')
  })

  it('refuses a missing or blank token before it calls authenticate', async () => {
    const authenticate = vi.fn(() => ({ id: 'u1' }))
    const { hub, server } = setup({ authenticate })
    for (const token of [undefined, '', '   ']) {
      const c = await client(hub)
      c.send({ type: 'hello', versions: [1], ...(token === undefined ? {} : { token }) })
      expect(await c.next()).toMatchObject({ type: 'error', code: 'unauthorized' })
    }
    expect(await server.authenticate(undefined)).toBeNull()
    expect(await server.authenticate(' ')).toBeNull()
    expect(authenticate).not.toHaveBeenCalled()
  })

  it('gives a missing token to authenticate when allowAnonymous is set', async () => {
    const authenticate = vi.fn((token: string | undefined) => ({ id: token ?? 'anonymous' }))
    const { hub } = setup({ authenticate, allowAnonymous: true })
    const c = await client(hub)
    c.send({ type: 'hello', versions: [1] })
    expect(await c.next()).toMatchObject({ type: 'welcome', user: { id: 'anonymous' } })
    expect(authenticate).toHaveBeenCalledWith(undefined)
  })

  it('refuses a hello with no common version', async () => {
    const { hub } = setup()
    const c = await client(hub)
    c.send({ type: 'hello', versions: [99] })
    expect(await c.next()).toMatchObject({ type: 'error', code: 'unsupported-version' })
  })

  it('needs hello before other messages', async () => {
    const { hub } = setup()
    const c = await client(hub)
    c.send({ type: 'ping', id: 'p1' })
    expect(await c.next()).toMatchObject({ type: 'error', ref: 'p1', code: 'invalid-message' })
  })
})

describe('rooms and the store feed', () => {
  it('acks a join and a leave, and refuses a write to a room that is not joined', async () => {
    const { hub } = setup()
    const a = await joined(hub, 'note:1')
    a.send({ type: 'write', id: 'w1', room: 'note:2', op: note('x') })
    expect(await a.next()).toMatchObject({ type: 'error', ref: 'w1', code: 'not-joined' })
    a.send({ type: 'leave', id: 'l1', room: 'note:1' })
    expect(await a.next()).toEqual({ type: 'ack', ref: 'l1' })
  })

  it('asks authorize for each join and write', async () => {
    const authorize = vi.fn(
      (_user, room: string, action: string) => room !== 'secret' && action !== 'write',
    )
    const { hub } = setup({ authorize })
    const a = await joined(hub, 'note:1', 'u1')
    expect(authorize).toHaveBeenCalledWith({ id: 'u1' }, 'note:1', 'join')
    a.send({ type: 'write', id: 'w1', room: 'note:1', op: note('x') })
    expect(await a.next()).toMatchObject({ type: 'error', ref: 'w1', code: 'forbidden' })
    expect(authorize).toHaveBeenCalledWith({ id: 'u1' }, 'note:1', 'write')
    a.send({ type: 'join', id: 'j2', room: 'secret' })
    expect(await a.next()).toMatchObject({ type: 'error', ref: 'j2', code: 'forbidden' })
    expect(authorize).toHaveBeenCalledWith({ id: 'u1' }, 'secret', 'join')
  })

  it('lets a room guard decide a room before the authorize hook', async () => {
    const authorize = vi.fn(() => true)
    const { hub, server } = setup({ authorize })
    const stop = server.guard((user, room, action) => {
      if (!room.startsWith('desk:')) return undefined
      return action === 'join' && user?.id === 'agent'
    })
    const agent = await joined(hub, 'desk:1', 'agent')
    expect(authorize).not.toHaveBeenCalled()
    agent.send({ type: 'write', id: 'w1', room: 'desk:1', op: note('a') })
    expect(await agent.next()).toMatchObject({ type: 'error', ref: 'w1', code: 'forbidden' })
    const other = await joined(hub, 'note:1', 'u1')
    expect(authorize).toHaveBeenCalledWith({ id: 'u1' }, 'note:1', 'join')
    other.send({ type: 'join', id: 'j2', room: 'desk:1' })
    expect(await other.next()).toMatchObject({ type: 'error', ref: 'j2', code: 'forbidden' })
    expect(await server.allows({ id: 'agent' }, 'desk:2', 'join')).toBe(true)
    expect(await server.allows({ id: 'agent' }, 'user:u2', 'join')).toBe(false)
    stop()
    expect(await server.allows({ id: 'u1' }, 'desk:2', 'join')).toBe(true)
  })

  it('lets a room guard allow a room when the host has no authorize hook', async () => {
    const { server } = setup()
    server.guard((_user, room) => (room === 'desk' ? false : undefined))
    expect(await server.allows({ id: 'u1' }, 'desk', 'join')).toBe(false)
    expect(await server.allows({ id: 'u1' }, 'note:1', 'join')).toBe(true)
  })

  it('lets a user join only the own per-user room', async () => {
    const { hub } = setup({ authorize: () => true })
    const a = await joined(hub, 'user:u1', 'u1')
    a.send({ type: 'join', id: 'j2', room: 'user:u2' })
    expect(await a.next()).toMatchObject({ type: 'error', ref: 'j2', code: 'forbidden' })
  })

  it('acks a write with the cursor and sends the feed to the other members only', async () => {
    const { hub } = setup()
    const a = await joined(hub, 'note:1')
    const b = await joined(hub, 'note:1')
    a.send({ type: 'write', id: 'w1', room: 'note:1', op: note('Plan') })
    expect(await a.next()).toEqual({ type: 'ack', ref: 'w1', cursor: 'c1' })
    expect(await b.next()).toEqual({
      type: 'feed',
      room: 'note:1',
      cursor: 'c1',
      ops: [note('Plan')],
    })
    expect(await a.quiet()).toBe(true)
  })

  it('sends a reject from handleWrite, and the feed does not change', async () => {
    const { hub } = setup({
      handleWrite: () => ({ ok: false, status: 422, errors: [{ title: 'Invalid' }] }),
    })
    const a = await joined(hub, 'note:1')
    const b = await joined(hub, 'note:1')
    a.send({ type: 'write', id: 'w1', room: 'note:1', op: note('') })
    expect(await a.next()).toEqual({
      type: 'reject',
      ref: 'w1',
      status: 422,
      errors: [{ title: 'Invalid' }],
    })
    expect(await b.quiet()).toBe(true)
  })

  it('acks with the server document of handleWrite and feeds that document', async () => {
    const document = { data: { type: 'note', id: '1', attributes: { title: 'Server' } } }
    const { hub } = setup({ handleWrite: () => ({ ok: true, document }) })
    const a = await joined(hub, 'note:1')
    const b = await joined(hub, 'note:1')
    a.send({ type: 'write', id: 'w1', room: 'note:1', op: note('x') })
    expect(await a.next()).toEqual({ type: 'ack', ref: 'w1', cursor: 'c1', document })
    expect(await b.next()).toMatchObject({ ops: [{ op: 'upsert', document }] })
  })

  it('answers an exception of a hook with a safe internal error', async () => {
    const onError = vi.fn()
    const { hub } = setup({
      handleWrite: () => {
        throw new Error('db password is hunter2')
      },
      onError,
    })
    const a = await joined(hub, 'note:1')
    a.send({ type: 'write', id: 'w1', room: 'note:1', op: note('x') })
    const error = await a.next()
    expect(error).toMatchObject({ type: 'error', ref: 'w1', code: 'internal' })
    expect(JSON.stringify(error)).not.toContain('hunter2')
    expect(onError).toHaveBeenCalled()
  })

  it('publishes host changes, and replays the feed after `since` on a join', async () => {
    const { hub, server } = setup()
    const a = await joined(hub, 'note:1')
    expect(server.publish('note:1', note('One').document)).toBe('c1')
    expect(server.remove('note:1', { type: 'note', id: '2' })).toBe('c2')
    expect(await a.next()).toMatchObject({ type: 'feed', cursor: 'c1' })
    expect(await a.next()).toEqual({
      type: 'feed',
      room: 'note:1',
      cursor: 'c2',
      ops: [{ op: 'delete', ref: { type: 'note', id: '2' } }],
    })
    a.send({ type: 'join', id: 'j2', room: 'note:1', since: 'c1' })
    expect(await a.next()).toEqual({ type: 'ack', ref: 'j2', cursor: 'c2' })
    expect(await a.next()).toMatchObject({ type: 'feed', cursor: 'c2', ops: [{ op: 'delete' }] })
  })

  it('sends the snapshot of a room after the ack of a join with no `since`', async () => {
    const { hub, server } = setup({ limits: { maxOps: 2 } })
    const seen: unknown[] = []
    const stop = server.snapshot((room, user) => {
      seen.push([room, user?.id])
      return room === 'job:1' ? ['a', 'b', 'c'].map(id => ({ data: { type: 'job', id } })) : []
    })
    server.snapshot(room =>
      Promise.resolve(room === 'job:1' ? [{ data: { type: 'job', id: 'd' } }] : []),
    )
    server.publish('job:1', { data: { type: 'job', id: 'a' } })
    const a = await client(hub)
    a.send({ type: 'hello', versions: [1], token: 'u1' })
    await a.next()
    a.send({ type: 'join', id: 'j1', room: 'job:1' })
    expect(await a.next()).toEqual({ type: 'ack', ref: 'j1', cursor: 'c1' })
    // Chunks of maxOps, each with the cursor of the ack.
    const ids = []
    for (let i = 0; i < 2; i++) {
      const feed = await a.next()
      expect(feed).toMatchObject({ type: 'feed', room: 'job:1', cursor: 'c1' })
      if (feed.type === 'feed')
        for (const op of feed.ops) if (op.op === 'upsert') ids.push(op.document.data)
    }
    expect(ids).toEqual(['a', 'b', 'c', 'd'].map(id => ({ type: 'job', id })))
    expect(seen).toEqual([['job:1', 'u1']])
    // A room with no snapshot gets no feed.
    a.send({ type: 'join', id: 'j2', room: 'note:1' })
    expect(await a.next()).toMatchObject({ type: 'ack', ref: 'j2' })
    expect(await a.quiet()).toBe(true)
    // A provider that is removed gives nothing more.
    stop()
    a.send({ type: 'join', id: 'j3', room: 'job:1' })
    expect(await a.next()).toMatchObject({ type: 'ack', ref: 'j3' })
    expect(await a.next()).toMatchObject({
      type: 'feed',
      ops: [{ document: { data: { id: 'd' } } }],
    })
  })

  it('sends a change that comes during the snapshot read after the snapshot', async () => {
    const { hub, server } = setup()
    let ready: (documents: { data: { type: string; id: string } }[]) => void = () => {}
    let asked: () => void = () => {}
    const reading = new Promise<void>(resolve => (asked = resolve))
    server.snapshot(
      () =>
        new Promise(resolve => {
          ready = resolve
          asked()
        }),
    )
    const a = await client(hub)
    a.send({ type: 'hello', versions: [1], token: 'u1' })
    await a.next()
    a.send({ type: 'join', id: 'j1', room: 'lock:1' })
    expect(await a.next()).toMatchObject({ type: 'ack', ref: 'j1' })
    await reading
    // The provider read the lock, and then the lock ended before the snapshot went out.
    server.remove('lock:1', { type: 'lock', id: 'a' })
    server.publish('other:1', { data: { type: 'job', id: 'b' } })
    ready([{ data: { type: 'lock', id: 'a' } }])
    // The old state first, then the change: the member ends with the newest state.
    expect(await a.next()).toMatchObject({ type: 'feed', ops: [{ op: 'upsert' }] })
    expect(await a.next()).toMatchObject({ type: 'feed', ops: [{ op: 'delete' }] })
    // A later change goes out at once.
    server.publish('lock:1', { data: { type: 'lock', id: 'c' } })
    expect(await a.next()).toMatchObject({ type: 'feed', ops: [{ op: 'upsert' }] })
  })

  it('sends the snapshot after a reset, and not after a replay', async () => {
    const { hub, server } = setup()
    server.snapshot(() => [{ data: { type: 'job', id: 'a' } }])
    const a = await joined(hub, 'job:1')
    expect(await a.next()).toMatchObject({ type: 'feed', cursor: 'c0' })
    server.publish('job:1', { data: { type: 'job', id: 'b' } })
    await a.next()
    a.send({ type: 'join', id: 'j2', room: 'job:1', since: 'c1' })
    expect(await a.next()).toEqual({ type: 'ack', ref: 'j2', cursor: 'c1' })
    expect(await a.quiet()).toBe(true)
    a.send({ type: 'join', id: 'j3', room: 'job:1', since: 'c9' })
    expect(await a.next()).toEqual({ type: 'ack', ref: 'j3', cursor: 'c1', reset: true })
    expect(await a.next()).toMatchObject({ type: 'feed', cursor: 'c1', ops: [{ op: 'upsert' }] })
  })

  it('reports a snapshot provider that throws, and still sends the other snapshots', async () => {
    const onError = vi.fn()
    const { hub, server } = setup({ onError })
    server.snapshot(() => {
      throw new Error('hunter2')
    })
    server.snapshot(() => [{ data: { type: 'job', id: 'a' } }])
    const a = await joined(hub, 'job:1')
    expect(await a.next()).toMatchObject({
      type: 'feed',
      ops: [{ document: { data: { id: 'a' } } }],
    })
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it('refuses a notification outside the per-user room, in a write and in publish', async () => {
    const { hub, server } = setup()
    const a = await joined(hub, 'note:1')
    const fake = {
      type: 'notification',
      id: 'n1',
      attributes: { verb: 'x', createdAt: '2026-12-03T10:00:00.000Z', readAt: null, seenAt: null },
      relationships: {
        actor: { data: { type: 'user', id: 'u9' } },
        target: { data: { type: 'note', id: '1' } },
      },
    }
    a.send({
      type: 'write',
      id: 'w1',
      room: 'note:1',
      op: { op: 'upsert', document: { data: fake } },
    })
    expect(await a.next()).toMatchObject({ type: 'reject', ref: 'w1', status: 403 })
    const included = { data: note('x').document.data, included: [fake] }
    a.send({ type: 'write', id: 'w2', room: 'note:1', op: { op: 'upsert', document: included } })
    expect(await a.next()).toMatchObject({ type: 'reject', ref: 'w2', status: 403 })
    expect(() => server.publish('note:1', { data: fake })).toThrow(/per-user room/)
  })

  it('gives the write id to handleWrite, so a host can find a resend', async () => {
    const handleWrite = vi.fn(() => ({ ok: true as const }))
    const { hub } = setup({ handleWrite })
    const a = await joined(hub, 'note:1')
    a.send({ type: 'write', id: 'w1', room: 'note:1', op: note('x') })
    await a.next()
    expect(handleWrite).toHaveBeenCalledWith(expect.objectContaining({ id: 'w1', room: 'note:1' }))
  })

  it('refuses to publish a document that is not valid', () => {
    const { server } = setup()
    expect(() => server.publish('note:1', { data: { type: 'note' } } as never)).toThrow(/data.id/)
  })

  it('limits the rooms of one connection', async () => {
    const { hub } = setup({ limits: { maxRooms: 1 } })
    const a = await joined(hub, 'note:1')
    a.send({ type: 'join', id: 'j2', room: 'note:2' })
    expect(await a.next()).toMatchObject({ type: 'error', ref: 'j2', code: 'rate-limited' })
  })
})

describe('floods and idle connections (S6)', () => {
  it('answers rate-limited over maxMessagesPerSecond, and takes more after a second', async () => {
    let now = 0
    const { hub } = setup({
      limits: { maxMessagesPerSecond: 2 },
      clock: { now: () => now, setTimeout, clearTimeout },
    })
    const c = await client(hub)
    c.send({ type: 'hello', versions: [1], token: 'guest' })
    await c.next()
    c.send({ type: 'ping', id: 'p1' })
    c.send({ type: 'ping', id: 'p2' })
    expect(await c.next()).toMatchObject({ type: 'pong', ref: 'p1' })
    expect(await c.next()).toMatchObject({ type: 'error', ref: 'p2', code: 'rate-limited' })
    now = 1000
    c.send({ type: 'ping', id: 'p3' })
    expect(await c.next()).toMatchObject({ type: 'pong', ref: 'p3' })
  })

  it('closes the connection with 1013 for a doc update over a limit, so no update goes silently', async () => {
    const { hub } = setup({ limits: { maxMessagesPerSecond: 2 } })
    const c = await client(hub)
    const closed = new Promise<number>(resolve => c.transport.onClose(info => resolve(info.code)))
    c.send({ type: 'hello', versions: [1], token: 'guest' })
    await c.next()
    c.send({ type: 'join', id: 'j1', room: 'note:1' })
    await c.next()
    c.send({ type: 'doc-update', room: 'note:1', doc: 'body', update: 'AAEC' })
    expect(await closed).toBe(1013)
  })

  it('answers rate-limited when the queue of a connection is full', async () => {
    let allow: (ok: boolean) => void = () => {}
    const { hub } = setup({
      limits: { maxQueue: 1 },
      authorize: (_user, room) => room !== 'slow' || new Promise<boolean>(r => (allow = r)),
    })
    const a = await joined(hub, 'note:1')
    a.send({ type: 'join', id: 'j1', room: 'slow' })
    a.send({ type: 'ping', id: 'p1' })
    expect(await a.next()).toMatchObject({ type: 'error', ref: 'p1', code: 'rate-limited' })
    allow(true)
    expect(await a.next()).toMatchObject({ type: 'ack', ref: 'j1' })
  })

  it('closes a connection with no hello after helloTimeoutMs', async () => {
    const clock = new FakeClock()
    const { hub } = setup({ clock, limits: { helloTimeoutMs: 1000 } })
    const c = await client(hub)
    clock.tick(999)
    expect(c.transport.isOpen).toBe(true)
    clock.tick(1)
    expect(c.transport.isOpen).toBe(false)
    const d = await client(hub)
    d.send({ type: 'hello', versions: [1], token: 'guest' })
    await d.next()
    clock.tick(5000)
    expect(d.transport.isOpen).toBe(true)
  })

  it('keeps a connection that sent hello in time, when authenticate is slow', async () => {
    const clock = new FakeClock()
    let answer = (_user: { id: string }) => {}
    const { hub } = setup({
      clock,
      limits: { helloTimeoutMs: 5000 },
      authenticate: () => new Promise(resolve => (answer = resolve)),
    })
    const c = await client(hub)
    const closed = vi.fn()
    c.transport.onClose(closed)
    c.send({ type: 'hello', versions: [1], token: 'u1' })
    await c.quiet()
    clock.tick(5000)
    answer({ id: 'u1' })
    expect(await c.next()).toMatchObject({ type: 'welcome', user: { id: 'u1' } })
    expect(closed).not.toHaveBeenCalled()
  })

  it('keeps the rate of a connection when the clock of the host goes back', async () => {
    let now = 3_600_000
    const { hub } = setup({
      clock: { now: () => now, setTimeout, clearTimeout },
      limits: { maxMessagesPerSecond: 5 },
    })
    const c = await joined(hub, 'n')
    now = 0
    c.send({ type: 'ping', id: 'p1' })
    expect(await c.next()).toEqual({ type: 'pong', ref: 'p1' })
  })

  it('closes a connection over maxConnections', async () => {
    const { hub, server } = setup({ limits: { maxConnections: 1 } })
    await client(hub)
    const extra = await client(hub)
    await new Promise(r => setTimeout(r, 0))
    expect(extra.transport.isOpen).toBe(false)
    expect(server.connections).toBe(1)
  })
})

describe('TextSocket backpressure (S6)', () => {
  it('closes the wire when the buffer of the sink is over maxBufferedBytes', () => {
    const closes: number[] = []
    let buffered = 0
    const socket = new TextSocket(
      {
        send: () => void (buffered += 100),
        close: code => void closes.push(code),
        buffered: () => buffered,
      },
      { maxBufferedBytes: 150 },
    )
    socket.send({ type: 'pong', ref: 'p1' })
    expect(closes).toEqual([])
    socket.send({ type: 'pong', ref: 'p2' })
    expect(closes).toEqual([1013])
    expect(socket.isOpen).toBe(false)
  })
})

describe('cursors and reset (R11)', () => {
  const publish = (server: DovetailServer, n: number) => {
    for (let i = 0; i < n; i++) server.publish('note:1', note(`v${i}`).document)
  }

  it('answers a join with reset, and sends no feed, when it cannot replay after since', async () => {
    const { hub, server } = setup({ limits: { feedHistory: 2 } })
    const a = await joined(hub, 'other')
    a.send({ type: 'join', id: 'j1', room: 'note:1', since: 'c5' })
    expect(await a.next()).toEqual({ type: 'ack', ref: 'j1', cursor: 'c0', reset: true })
    publish(server, 3)
    expect(await a.next()).toMatchObject({ type: 'feed', cursor: 'c1' })
    await a.next()
    await a.next()
    a.send({ type: 'join', id: 'j2', room: 'note:1', since: 'c0' })
    expect(await a.next()).toEqual({ type: 'ack', ref: 'j2', cursor: 'c3', reset: true })
    a.send({ type: 'join', id: 'j3', room: 'note:1', since: 'c1' })
    expect(await a.next()).toEqual({ type: 'ack', ref: 'j3', cursor: 'c3' })
    expect(await a.next()).toMatchObject({ type: 'feed', cursor: 'c3', ops: [{}, {}] })
    a.send({ type: 'join', id: 'j4', room: 'note:1', since: 'x7' })
    expect(await a.next()).toMatchObject({ ref: 'j4', reset: true })
    expect(await a.quiet()).toBe(true)
  })

  it('starts the cursors of a new room after each cursor of this process, also when the clock stops', () => {
    const { server } = setup()
    publish(server, 3)
    expect(server.publish('note:2', note('x').document)).toBe('c4')
  })

  it('sends the feed after since in messages of maxOps', async () => {
    const { hub, server } = setup({ limits: { maxOps: 2 } })
    publish(server, 5)
    const a = await joined(hub, 'other')
    a.send({ type: 'join', id: 'j1', room: 'note:1', since: 'c0' })
    expect(await a.next()).toEqual({ type: 'ack', ref: 'j1', cursor: 'c5' })
    const feeds = [await a.next(), await a.next(), await a.next()]
    expect(feeds.map(m => m.type === 'feed' && [m.cursor, m.ops.length])).toEqual([
      ['c2', 2],
      ['c4', 2],
      ['c5', 1],
    ])
  })

  it('starts the cursors of a room after each cursor of an earlier process', async () => {
    const before = setup({ clock: { now: () => 5, setTimeout, clearTimeout } })
    publish(before.server, 1)
    expect(before.server.publish('note:1', note('x').document)).toBe('c5002')
    before.server.close()
    const after = setup({ clock: { now: () => 6, setTimeout, clearTimeout } })
    publish(after.server, 3)
    const a = await joined(after.hub, 'other')
    a.send({ type: 'join', id: 'j1', room: 'note:1', since: 'c5002' })
    expect(await a.next()).toEqual({ type: 'ack', ref: 'j1', cursor: 'c6003', reset: true })
  })

  it('limits the feed history in bytes', async () => {
    const { hub, server } = setup({ limits: { feedHistoryBytes: 300 } })
    for (let i = 0; i < 5; i++) server.publish('note:1', note('x'.repeat(100)).document)
    const a = await joined(hub, 'other')
    a.send({ type: 'join', id: 'j1', room: 'note:1', since: 'c0' })
    expect(await a.next()).toMatchObject({ reset: true })
    a.send({ type: 'join', id: 'j2', room: 'note:1', since: 'c4' })
    expect(await a.next()).toEqual({ type: 'ack', ref: 'j2', cursor: 'c5' })
    expect(await a.next()).toMatchObject({ cursor: 'c5' })
  })

  it('forgets a room with no members after roomIdleMs', async () => {
    const clock = new FakeClock()
    const { hub, server } = setup({ clock, limits: { roomIdleMs: 1000 } })
    const a = await joined(hub, 'note:1')
    server.publish('note:1', note('x').document)
    await a.next()
    server.publish('lonely', note('x').document)
    clock.tick(999)
    expect(server.rooms).toBe(2)
    clock.tick(1)
    expect(server.rooms).toBe(1)
    a.send({ type: 'leave', id: 'l1', room: 'note:1' })
    expect(await a.next()).toMatchObject({ ref: 'l1' })
    clock.tick(999)
    expect(server.rooms).toBe(1)
    clock.tick(1)
    expect(server.rooms).toBe(0)
  })
})

describe('an onError hook that throws', () => {
  it('does not stop the frames of the connection or the end of the session', async () => {
    const rejections = vi.fn()
    process.on('unhandledRejection', rejections)
    const ended = vi.fn()
    const { hub } = setup({
      authorize: () => {
        throw new Error('the database is down')
      },
      onSessionEnd: info => {
        ended(info.rooms)
        throw new Error('the database is down')
      },
      onError: () => {
        throw new Error('the log is down')
      },
    })
    const c = await client(hub)
    c.send({ type: 'hello', versions: [1], token: 'u1' })
    await c.next()
    c.send({ type: 'join', id: 'j', room: 'n' })
    expect(await c.next()).toMatchObject({ type: 'error', ref: 'j', code: 'internal' })
    c.send({ type: 'ping', id: 'p' })
    expect(await c.next()).toEqual({ type: 'pong', ref: 'p' })
    c.transport.close()
    await c.quiet()
    expect(ended).toHaveBeenCalledTimes(1)
    expect(rejections).not.toHaveBeenCalled()
    process.off('unhandledRejection', rejections)
  })

  it('does not stop the feed of a room after a snapshot provider that throws', async () => {
    const { hub, server } = setup({
      onError: () => {
        throw new Error('the log is down')
      },
    })
    server.snapshot(() => {
      throw new Error('the database is down')
    })
    const a = await joined(hub, 'job:1')
    server.publish('job:1', { data: { type: 'job', id: 'a' } })
    expect(await a.next()).toMatchObject({ type: 'feed', room: 'job:1' })
  })
})

describe('memory limits (S5)', () => {
  it('refuses a doc update over the size limit of MemoryDocPersistence with too-large', async () => {
    const { hub } = setup({ docs: new MemoryDocPersistence({ maxDocBytes: 6 }) })
    const a = await joined(hub, 'note:1')
    a.send({ type: 'doc-update', room: 'note:1', doc: 'body', update: 'AAEC' })
    a.send({ type: 'doc-update', room: 'note:1', doc: 'body', update: 'AAED' })
    expect(await a.next()).toMatchObject({ type: 'error', code: 'too-large' })
  })
})

describe('the end of a session', () => {
  it('calls onSessionEnd once with the session, its user and its rooms when a connection closes', async () => {
    const ended: unknown[] = []
    const { hub } = setup({ onSessionEnd: session => void ended.push(session) })
    const c = await joined(hub, 'note:1', 'ana')
    c.send({ type: 'join', id: 'j2', room: 'note:2' })
    await c.next()
    expect(ended).toEqual([])
    c.transport.close()
    await new Promise(r => setTimeout(r, 0))
    expect(ended).toEqual([{ id: c.session, user: { id: 'ana' }, rooms: ['note:1', 'note:2'] }])
  })

  it('does not keep a session in a room when the connection closes during the join', async () => {
    const ended: { rooms: string[] }[] = []
    let allow: (ok: boolean) => void = () => {}
    const { hub, server } = setup({
      authorize: (_user, room) => room !== 'slow' || new Promise<boolean>(r => (allow = r)),
      onSessionEnd: info => void ended.push(info),
    })
    const c = await client(hub)
    c.send({ type: 'hello', versions: [1], token: 'guest' })
    await c.next()
    c.send({ type: 'join', id: 'j1', room: 'slow' })
    await new Promise(r => setTimeout(r, 0))
    c.transport.close()
    await new Promise(r => setTimeout(r, 0))
    allow(true)
    await new Promise(r => setTimeout(r, 0))
    expect(server.rooms).toBe(0)
    expect(ended).toEqual([expect.objectContaining({ rooms: [] })])
  })

  it('calls onSessionEnd after the frames of the session that are still in work', async () => {
    const order: string[] = []
    let allow: (ok: boolean) => void = () => {}
    const { hub } = setup({
      authorize: (_user, _room, action) =>
        action === 'join' || new Promise<boolean>(resolve => (allow = resolve)),
      handleWrite: () => {
        order.push('write')
        return { ok: true }
      },
      onSessionEnd: () => void order.push('end'),
    })
    const c = await joined(hub, 'note:1')
    c.send({ type: 'write', id: 'w1', room: 'note:1', op: note('A') })
    await new Promise(r => setTimeout(r, 0))
    c.transport.close()
    await new Promise(r => setTimeout(r, 0))
    expect(order).toEqual([])
    allow(true)
    await new Promise(r => setTimeout(r, 0))
    expect(order).toEqual(['write', 'end'])
  })

  it('sends an exception of onSessionEnd to onError', async () => {
    const onError = vi.fn()
    const { hub } = setup({
      onSessionEnd: () => {
        throw new Error('boom')
      },
      onError,
    })
    const c = await joined(hub, 'note:1')
    c.transport.close()
    await new Promise(r => setTimeout(r, 0))
    expect(onError).toHaveBeenCalledWith(new Error('boom'))
  })
})

describe('docs', () => {
  it('relays an update with the origin, and answers step 1 with the stored updates', async () => {
    const { hub } = setup()
    const a = await joined(hub, 'note:1')
    const b = await joined(hub, 'note:1')
    b.send({ type: 'doc-sync', room: 'note:1', doc: 'body', step: 1, stateVector: '' })
    expect(await b.next()).toEqual({
      type: 'doc-sync',
      room: 'note:1',
      doc: 'body',
      step: 2,
      update: '',
    })
    a.send({ type: 'doc-update', room: 'note:1', doc: 'body', update: 'AAEC' })
    a.send({ type: 'doc-sync', room: 'note:1', doc: 'body', step: 2, update: 'AAED' })
    expect(await b.next()).toEqual({
      type: 'doc-update',
      room: 'note:1',
      doc: 'body',
      update: 'AAEC',
      origin: a.session,
    })
    expect(await b.next()).toMatchObject({ type: 'doc-update', update: 'AAED' })
    b.send({ type: 'doc-sync', room: 'note:1', doc: 'body', step: 1, stateVector: '' })
    expect(await b.next()).toMatchObject({ step: 2, update: 'AAEC' })
    expect(await b.next()).toMatchObject({ step: 2, update: 'AAED' })
    expect(await a.quiet()).toBe(true)
  })

  it('sends one merged step 2 with mergeUpdates', async () => {
    const { hub } = setup({ mergeUpdates: updates => Uint8Array.of(updates.length) })
    const a = await joined(hub, 'note:1')
    a.send({ type: 'doc-update', room: 'note:1', doc: 'body', update: 'AAEC' })
    a.send({ type: 'doc-update', room: 'note:1', doc: 'body', update: 'AAED' })
    a.send({ type: 'doc-sync', room: 'note:1', doc: 'body', step: 1, stateVector: '' })
    expect(await a.next()).toMatchObject({ step: 2, update: 'Ag==' })
  })

  it('refuses a doc update and a step 2 that authorize does not allow as a write', async () => {
    const authorize = vi.fn((_user, _room, action: string) => action !== 'write')
    const { hub } = setup({ authorize })
    const a = await joined(hub, 'note:1')
    const b = await joined(hub, 'note:1')
    a.send({ type: 'doc-update', room: 'note:1', doc: 'body', update: 'AAEC' })
    expect(await a.next()).toMatchObject({ type: 'error', code: 'forbidden' })
    a.send({ type: 'doc-sync', room: 'note:1', doc: 'body', step: 2, update: 'AAED' })
    expect(await a.next()).toMatchObject({ type: 'error', code: 'forbidden' })
    expect(authorize).toHaveBeenCalledWith({ id: 'guest' }, 'note:1', 'write')
    expect(await b.quiet()).toBe(true)
    b.send({ type: 'doc-sync', room: 'note:1', doc: 'body', step: 1, stateVector: '' })
    expect(await b.next()).toMatchObject({ step: 2, update: '' })
  })

  it('refuses an update that validateUpdate refuses, and does not store or relay it', async () => {
    const validateUpdate = vi.fn((update: Uint8Array) => update.length !== 3 || update[2] !== 2)
    const { hub } = setup({ validateUpdate })
    const a = await joined(hub, 'note:1')
    const b = await joined(hub, 'note:1')
    a.send({ type: 'doc-update', room: 'note:1', doc: 'body', update: 'AAEC' })
    expect(await a.next()).toMatchObject({ type: 'error', code: 'invalid-message' })
    expect(validateUpdate).toHaveBeenCalledWith(
      Uint8Array.of(0, 1, 2),
      expect.objectContaining({ room: 'note:1', doc: 'body', user: { id: 'guest' } }),
    )
    expect(await b.quiet()).toBe(true)
    b.send({ type: 'doc-sync', room: 'note:1', doc: 'body', step: 1, stateVector: '' })
    expect(await b.next()).toMatchObject({ step: 2, update: '' })
  })

  it('sends the stored updates one by one when mergeUpdates throws', async () => {
    const onError = vi.fn()
    const { hub } = setup({
      mergeUpdates: () => {
        throw new Error('bad update')
      },
      onError,
    })
    const a = await joined(hub, 'note:1')
    a.send({ type: 'doc-update', room: 'note:1', doc: 'body', update: 'AAEC' })
    a.send({ type: 'doc-update', room: 'note:1', doc: 'body', update: 'AAED' })
    a.send({ type: 'doc-sync', room: 'note:1', doc: 'body', step: 1, stateVector: '' })
    expect(await a.next()).toMatchObject({ step: 2, update: 'AAEC' })
    expect(await a.next()).toMatchObject({ step: 2, update: 'AAED' })
    expect(onError).toHaveBeenCalledWith(new Error('bad update'))
  })

  it('refuses each doc sync for a room that is not joined', async () => {
    const { hub, server } = setup()
    await server.writeDoc('secret', 'body', new Uint8Array([1]))
    const c = await joined(hub, 'note:1')
    c.send({ type: 'doc-sync', room: 'secret', doc: 'body', step: 1, stateVector: '' })
    expect(await c.next()).toMatchObject({ type: 'error', code: 'not-joined' })
    c.send({ type: 'doc-sync', room: 'secret', doc: 'body', step: 2, update: 'AAEC' })
    expect(await c.next()).toMatchObject({ type: 'error', code: 'not-joined' })
    expect(await c.quiet()).toBe(true)
  })

  it('refuses a doc update for a room that is not joined', async () => {
    const { hub } = setup()
    const a = await joined(hub, 'note:1')
    a.send({ type: 'doc-update', room: 'note:9', doc: 'body', update: 'AAEC' })
    expect(await a.next()).toMatchObject({ type: 'error', code: 'not-joined' })
  })
})

describe('awareness identity (S9)', () => {
  it('sets state.user.id to the user of the session by default', async () => {
    const { hub } = setup()
    const a = await joined(hub, 'note:1', 'u1')
    const b = await joined(hub, 'note:1', 'u2')
    a.send({
      type: 'awareness',
      room: 'note:1',
      state: { user: { id: 'u2', name: 'Fake' }, typing: true },
    })
    expect(await b.next()).toMatchObject({
      state: { user: { id: 'u1', name: 'Fake' }, typing: true },
    })
  })

  it('lets authorizeAwareness change or refuse a state', async () => {
    const { hub } = setup({
      authorizeAwareness: (user, _room, state) =>
        state['typing'] === 'no' ? false : { ...state, by: user?.id ?? null },
    })
    const a = await joined(hub, 'note:1', 'u1')
    const b = await joined(hub, 'note:1', 'u2')
    a.send({ type: 'awareness', room: 'note:1', state: { typing: 'no' } })
    expect(await a.next()).toMatchObject({ type: 'error', code: 'forbidden' })
    a.send({ type: 'awareness', room: 'note:1', state: { typing: true } })
    expect(await b.next()).toMatchObject({ state: { typing: true, by: 'u1' } })
  })
})

describe('authorizeAwareness answers', () => {
  it('relays no state of a connection that closed while the hook was in work', async () => {
    let answer = (_state: { typing: boolean }) => {}
    const { hub } = setup({
      authorizeAwareness: () => new Promise(resolve => (answer = resolve)),
    })
    const a = await joined(hub, 'n')
    const b = await joined(hub, 'n')
    a.send({ type: 'awareness', room: 'n', state: { typing: true } })
    expect(await a.quiet()).toBe(true)
    a.transport.close()
    await a.quiet()
    answer({ typing: true })
    expect(await b.quiet()).toBe(true)
  })

  it('refuses each answer that is not an object', async () => {
    for (const answer of [undefined, true, 'state']) {
      const { hub } = setup({ authorizeAwareness: () => answer as never })
      const a = await joined(hub, 'n')
      const b = await joined(hub, 'n')
      a.send({ type: 'awareness', room: 'n', state: { typing: true } })
      expect(await a.next()).toMatchObject({ type: 'error', code: 'forbidden' })
      expect(await b.quiet()).toBe(true)
    }
  })
})

describe('authorize answers (S13)', () => {
  it('allows only true: a hook that gives undefined refuses', async () => {
    const { hub } = setup({ authorize: vi.fn() })
    const c = await client(hub)
    c.send({ type: 'hello', versions: [1], token: 'u1' })
    await c.next()
    c.send({ type: 'join', id: 'j1', room: 'note:1' })
    expect(await c.next()).toMatchObject({ type: 'error', ref: 'j1', code: 'forbidden' })
  })

  it('warns at the start when authenticate has no authorize', () => {
    const onWarning = vi.fn()
    createDovetailServer({ authenticate: () => null, onWarning })
    createDovetailServer({ authenticate: () => null, authorize: () => true, onWarning })
    createDovetailServer({ onWarning })
    expect(onWarning).toHaveBeenCalledTimes(1)
    expect(onWarning.mock.calls[0]?.[0]).toMatch(/authorize/)
  })
})

describe('awareness', () => {
  it('relays the state with the client id, and removes it on leave and on close', async () => {
    const { hub } = setup()
    const a = await joined(hub, 'note:1')
    const b = await joined(hub, 'note:1')
    a.send({ type: 'awareness', room: 'note:1', state: { typing: true } })
    expect(await b.next()).toEqual({
      type: 'awareness',
      room: 'note:1',
      clientId: a.session,
      state: { typing: true },
    })
    a.send({ type: 'leave', id: 'l1', room: 'note:1' })
    expect(await b.next()).toEqual({
      type: 'awareness',
      room: 'note:1',
      clientId: a.session,
      state: null,
    })
    b.send({ type: 'awareness', room: 'note:1', state: { typing: false } })
    // No presence snapshot at a join (ADR 0012): `c` gets only the removal.
    const c = await joined(hub, 'note:1')
    b.transport.close()
    expect(await c.next()).toMatchObject({ clientId: b.session, state: null })
  })

  it('removes a state that is older than the timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const hub = new FakeHub({ clock: { setTimeout: (run, ms) => Number(setTimeout(run, ms)) } })
      server = createDovetailServer({ awarenessTimeout: 1000 })
      const s = server
      hub.onConnection(peer => s.accept(peer))
      const pending = Promise.all([joined(hub, 'note:1'), joined(hub, 'note:1')])
      await vi.advanceTimersByTimeAsync(10)
      const [a, b] = await pending
      a.send({ type: 'awareness', room: 'note:1', state: { typing: true } })
      await vi.advanceTimersByTimeAsync(10)
      expect(await b.next()).toMatchObject({ state: { typing: true } })
      await vi.advanceTimersByTimeAsync(1000)
      expect(await b.next()).toMatchObject({ clientId: a.session, state: null })
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('notifications', () => {
  it('notifies a user on the per-user room, and other users do not get it', async () => {
    const { hub, server } = setup()
    const u2 = await joined(hub, 'user:u2', 'u2')
    const u3 = await joined(hub, 'user:u3', 'u3')
    const n = await server.notify('u2', {
      verb: 'commented',
      actor: { type: 'user', id: 'u1' },
      target: { type: 'note', id: '7' },
    })
    expect(n.attributes).toMatchObject({ verb: 'commented', readAt: null, seenAt: null })
    expect(await u2.next()).toMatchObject({
      type: 'feed',
      room: 'user:u2',
      ops: [{ op: 'upsert', document: { data: { type: 'notification', id: n.id } } }],
    })
    expect(await u3.quiet()).toBe(true)
  })

  it('marks read through a write, acks the stored state and feeds the other tabs', async () => {
    const { hub, server } = setup()
    const tab1 = await joined(hub, 'user:u2', 'u2')
    const tab2 = await joined(hub, 'user:u2', 'u2')
    const n = await server.notify('u2', {
      id: 'n1',
      verb: 'commented',
      actor: { type: 'user', id: 'u1' },
      target: { type: 'note', id: '7' },
    })
    await tab1.next()
    await tab2.next()
    const readAt = '2026-12-03T10:00:00.000Z'
    const changed = { ...n, attributes: { ...n.attributes, verb: 'hacked', readAt } }
    tab1.send({
      type: 'write',
      id: 'w1',
      room: 'user:u2',
      op: { op: 'upsert', document: { data: changed } },
    })
    const ack = await tab1.next()
    expect(ack).toMatchObject({
      type: 'ack',
      document: { data: { id: 'n1', attributes: { verb: 'commented', readAt } } },
    })
    expect(await tab2.next()).toMatchObject({ ops: [{ document: { data: { id: 'n1' } } }] })
    expect((await server.notifications.list('u2', { filter: 'unread' })).data).toEqual([])
  })

  it('sets a time only when it has no value, so an old queued write does not undo a change', async () => {
    const { hub, server } = setup()
    const tab = await joined(hub, 'user:u2', 'u2')
    const n = await server.notify('u2', {
      id: 'n1',
      verb: 'commented',
      actor: { type: 'user', id: 'u1' },
      target: { type: 'note', id: '7' },
    })
    await tab.next()
    const write = (id: string, attributes: Record<string, string | null>) =>
      tab.send({
        type: 'write',
        id,
        room: 'user:u2',
        op: {
          op: 'upsert',
          document: { data: { ...n, attributes: { ...n.attributes, ...attributes } } },
        },
      })
    const archivedAt = '2026-12-03T10:00:00.000Z'
    write('w1', { archivedAt })
    expect(await tab.next()).toMatchObject({ document: { data: { attributes: { archivedAt } } } })
    // A mark read from the queue, made before the archive: archivedAt is null in it.
    write('w2', { readAt: '2026-12-03T11:00:00.000Z', archivedAt: null })
    expect(await tab.next()).toMatchObject({
      document: { data: { attributes: { readAt: '2026-12-03T11:00:00.000Z', archivedAt } } },
    })
    write('w3', { readAt: '2026-12-03T12:00:00.000Z' })
    expect(await tab.next()).toMatchObject({
      document: { data: { attributes: { readAt: '2026-12-03T11:00:00.000Z', archivedAt } } },
    })
  })

  it('rejects each write to a per-user room that is not one notification with 422', async () => {
    const { hub } = setup()
    const tab = await joined(hub, 'user:u2', 'u2')
    const n = { type: 'notification', id: 'n1' }
    for (const data of [null, [], [n], { type: 'note', id: '1' }]) {
      const op = { op: 'upsert' as const, document: { data } }
      tab.send({ type: 'write', id: 'w1', room: 'user:u2', op })
      expect(await tab.next()).toMatchObject({ type: 'reject', ref: 'w1', status: 422 })
    }
    const op = { op: 'delete' as const, ref: n }
    tab.send({ type: 'write', id: 'w1', room: 'user:u2', op })
    expect(await tab.next()).toMatchObject({ type: 'reject', ref: 'w1', status: 422 })
  })

  it('rejects a write to an unknown notification with 404', async () => {
    const { hub, server } = setup()
    const tab = await joined(hub, 'user:u2', 'u2')
    const n = await server.notify('u2', {
      verb: 'commented',
      actor: { type: 'user', id: 'u1' },
      target: { type: 'note', id: '7' },
    })
    await tab.next()
    tab.send({
      type: 'write',
      id: 'w1',
      room: 'user:u2',
      op: { op: 'upsert', document: { data: { ...n, id: 'nope' } } },
    })
    expect(await tab.next()).toMatchObject({ type: 'reject', ref: 'w1', status: 404 })
  })

  it('marks all as read and archives, and feeds the changes', async () => {
    const { hub, server } = setup()
    const tab = await joined(hub, 'user:u2', 'u2')
    const payload = {
      verb: 'commented',
      actor: { type: 'user', id: 'u1' },
      target: { type: 'note', id: '7' },
    }
    const one = await server.notify('u2', payload)
    await server.notify('u2', payload)
    await tab.next()
    await tab.next()
    expect(await server.markAllRead('u2')).toBe(2)
    expect(await tab.next()).toMatchObject({ ops: [{ op: 'upsert' }, { op: 'upsert' }] })
    await server.archive('u2', one.id)
    expect(await tab.next()).toMatchObject({ ops: [{ document: { data: { id: one.id } } }] })
    expect((await server.notifications.list('u2', { filter: 'archived' })).data).toHaveLength(1)
  })
})
