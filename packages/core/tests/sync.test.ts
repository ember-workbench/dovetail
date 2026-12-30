import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Resource, ResourceIdentifier, StoreOp } from '@dovetail-ts/protocol'
import { Connection, SyncClient, WriteQueue, openDovetailDB } from '../src/index.ts'
import type { StoreSink, SyncClientOptions, SyncState } from '../src/index.ts'
import { installFakeIndexedDB } from '../../test-support/src/index.ts'
import { FakeServer, settle } from './helpers.ts'
import type { FakeServerOptions, JoinAnswer } from './helpers.ts'
import { FakeChannels, FakeLocks } from './tabs-fakes.ts'

/** A store in memory. A push merges the attributes, as `store.push` does. */
class MemorySink implements StoreSink {
  records = new Map<string, Resource>()

  apply(op: StoreOp): void {
    if (op.op === 'delete') {
      this.records.delete(`${op.ref.type}:${op.ref.id}`)
      return
    }
    const data = op.document.data
    for (const r of Array.isArray(data) ? data : data ? [data] : []) {
      const before = this.records.get(`${r.type}:${r.id}`)
      this.records.set(`${r.type}:${r.id}`, {
        ...r,
        attributes: { ...before?.attributes, ...r.attributes },
      })
    }
  }

  peek(ref: ResourceIdentifier): Resource | undefined {
    return this.records.get(`${ref.type}:${ref.id}`)
  }

  title(id: string): unknown {
    return this.records.get(`note:${id}`)?.attributes?.['title']
  }
}

const edit = (id: string, title: string): StoreOp => ({
  op: 'upsert',
  document: { data: { type: 'note', id, attributes: { title } } },
})

/** One origin: a server, and the locks and channels that its tabs share. */
function origin(options: FakeServerOptions = {}) {
  const server = new FakeServer(options)
  const locks = new FakeLocks()
  const channels = new FakeChannels()
  const tabs: SyncClient[] = []
  /** Opens a tab: a connection, a store, a queue on the shared IndexedDB, and a sync client. */
  const tab = async (extra: Partial<SyncClientOptions> = {}) => {
    const connection = new Connection({
      transport: () => server.hub.connect(),
      clock: server.clock,
      network: server.network,
      random: () => 1,
      backoff: { base: 100, max: 1000 },
      ackTimeout: 5000,
    })
    const sink = new MemorySink()
    const client = new SyncClient({
      connection,
      sink,
      queue: new WriteQueue(await openDovetailDB()),
      locks,
      channel: channels.channel(),
      clock: server.clock,
      random: () => 1,
      backoff: { base: 100, max: 1000 },
      ...extra,
    })
    tabs.push(client)
    await client.start()
    connection.connect()
    return { client, sink, connection }
  }
  return { server, clock: server.clock, tab, tabs }
}

describe('SyncClient', () => {
  let uninstall = () => {}
  let open: SyncClient[] = []
  beforeEach(() => (uninstall = installFakeIndexedDB()))
  afterEach(async () => {
    await Promise.all(open.map(client => client.stop()))
    open = []
    uninstall()
  })

  async function setup(options: FakeServerOptions = {}, extra: Partial<SyncClientOptions> = {}) {
    const o = origin(options)
    const first = await o.tab(extra)
    open = o.tabs
    await settle(o.clock)
    return { ...o, ...first }
  }

  it('applies a write at once, sends it, and empties the queue on the ack', async () => {
    const { server, clock, client, sink } = await setup()
    const id = await client.write('note:1', edit('1', 'A'))
    expect(sink.title('1')).toBe('A')
    await settle(clock)
    expect(server.sent('write')).toEqual([expect.objectContaining({ id, room: 'note:1' })])
    expect(client.state.queued).toBe(0)
    expect(client.state.leader).toBe(true)
  })

  it('joins the room of a write before it sends the write', async () => {
    const { server, clock, client } = await setup()
    await client.write('note:1', edit('1', 'A'))
    await settle(clock)
    expect(server.received.map(m => m.type)).toEqual(['hello', 'join', 'write', 'leave'])
  })

  it('leaves the room of a write after the answer when nothing else holds the room', async () => {
    const { server, clock, client, connection } = await setup()
    await client.write('note:1', edit('1', 'A'))
    await settle(clock)
    expect(server.sent('leave')).toEqual([expect.objectContaining({ room: 'note:1' })])
    expect(connection.rooms).toEqual([])
    expect(connection.holders('note:1')).toBe(0)
  })

  it('keeps a subscribed room joined after a write to it', async () => {
    const { server, clock, client, connection } = await setup()
    client.subscribe('note:1')
    await settle(clock)
    await client.write('note:1', edit('1', 'A'))
    await settle(clock)
    expect(server.sent('leave')).toEqual([])
    expect(connection.rooms).toEqual(['note:1'])
  })

  it('dead-letters a write to a room that the server removed it from', async () => {
    const { server, clock, client } = await setup()
    client.subscribe('note:1')
    await settle(clock)
    server.options.onJoin = () => ({ error: 'forbidden' })
    // The first write is on its way at the removal, so the server answers `not-joined`.
    server.options.onWrite = () => ({ error: 'not-joined' })
    server.push({ type: 'error', code: 'forbidden', room: 'note:1', message: 'No.' })
    const first = await client.write('note:1', edit('1', 'A'))
    await settle(clock, 1000)
    const second = await client.write('note:1', edit('2', 'B'))
    await settle(clock)
    expect(client.state.deadLetters.map(d => [d.id, d.status])).toEqual([
      [first, 403],
      [second, 403],
    ])
    expect(client.state.queued).toBe(0)
    expect(server.sent('write').length).toBeLessThan(2)
  })

  it('dead-letters each write to a forbidden room, and sends the writes of other rooms', async () => {
    const { server, clock, client } = await setup({
      onJoin: (room): JoinAnswer => (room === 'secret' ? { error: 'forbidden' } : {}),
    })
    const first = await client.write('secret', edit('1', 'A'))
    await settle(clock)
    const second = await client.write('secret', edit('2', 'B'))
    await client.write('note:1', edit('3', 'C'))
    await settle(clock)
    expect(client.state.deadLetters.map(d => [d.id, d.status])).toEqual([
      [first, 403],
      [second, 403],
    ])
    expect(server.sent('write').map(w => w.room)).toEqual(['note:1'])
    expect(client.state.queued).toBe(0)
  })

  it('queues writes while offline, and sends them when the network is back', async () => {
    const { server, clock, client } = await setup()
    server.network.set('offline')
    await settle(clock)
    await client.write('note:1', edit('1', 'A'))
    await client.write('note:1', edit('2', 'B'))
    await settle(clock)
    expect(client.state).toEqual(expect.objectContaining({ online: false, queued: 2 }))
    server.network.set('online')
    await settle(clock)
    expect(server.sent('write').map(w => w.op)).toEqual([edit('1', 'A'), edit('2', 'B')])
    expect(client.state).toEqual(expect.objectContaining({ online: true, queued: 0 }))
  })

  it('puts a rejected write in the dead letters, rolls it back, and can retry it', async () => {
    let refuse = true
    const { clock, client, sink } = await setup({
      onWrite: () => (refuse ? { status: 422, errors: [{ title: 'Invalid' }] } : { ack: true }),
    })
    const id = await client.write('note:1', edit('tmp-1', ''))
    await settle(clock)
    expect(sink.records.has('note:tmp-1')).toBe(false)
    expect(client.state.deadLetters).toEqual([
      expect.objectContaining({ id, status: 422, errors: [{ title: 'Invalid' }] }),
    ])
    expect(client.state.errors).toEqual([expect.objectContaining({ id, status: 422 })])
    refuse = false
    await client.retry(id)
    expect(sink.title('tmp-1')).toBe('')
    await settle(clock)
    expect(client.state.deadLetters).toEqual([])
    expect(client.state.errors).toEqual([])
    expect(client.state.queued).toBe(0)
  })

  it('discards a dead letter, and rolls back the queued writes that depend on it', async () => {
    const { clock, client, sink } = await setup({ onWrite: () => ({ status: 409, errors: [] }) })
    sink.apply(edit('1', 'Server'))
    const id = await client.write('note:1', edit('1', 'A'))
    await settle(clock)
    expect(sink.title('1')).toBe('Server')
    // The second write changes the same record, so it waits for the dead letter.
    await client.write('note:1', edit('1', 'B'))
    await settle(clock)
    expect(sink.title('1')).toBe('B')
    expect(client.state.queued).toBe(1)
    await client.discard(id)
    expect(sink.title('1')).toBe('Server')
    expect(client.state.queued).toBe(0)
    expect(client.state.deadLetters).toEqual([])
    expect(client.state.errors).toEqual([])
    expect(client.ledger.pending).toBe(0)
  })

  it('retries a write with backoff after a network error', async () => {
    let fail = 1
    const { server, clock, client } = await setup({
      onWrite: () => (fail-- > 0 ? 'drop' : { ack: true }),
    })
    await client.write('note:1', edit('1', 'A'))
    await settle(clock)
    expect(client.state.queued).toBe(1)
    await settle(clock, 1000)
    await settle(clock, 1000)
    expect(server.sent('write')).toHaveLength(2)
    expect(client.state.queued).toBe(0)
  })

  it('makes the backoff of a write longer after each error', async () => {
    const { server, clock, client } = await setup({ onWrite: () => ({ error: 'rate-limited' }) })
    await client.write('note:1', edit('1', 'A'))
    await settle(clock)
    const counts = [server.sent('write').length]
    for (const ms of [100, 100, 100, 200]) {
      await settle(clock, ms)
      counts.push(server.sent('write').length)
    }
    expect(counts).toEqual([1, 2, 2, 3, 3])
    server.options.onWrite = () => ({ ack: true })
    await settle(clock, 1000)
    expect(client.state.queued).toBe(0)
  })

  it('sends a write again after the ack timeout, so the queue does not stop', async () => {
    let silent = 1
    const { server, clock, client } = await setup({
      onWrite: () => (silent-- > 0 ? 'none' : { ack: true }),
    })
    await client.write('note:1', edit('1', 'A'))
    await settle(clock, 5000)
    await settle(clock, 1000)
    expect(server.sent('write')).toHaveLength(2)
    expect(client.state.queued).toBe(0)
  })

  it('waits in stop() for the send in flight, and its queue work', async () => {
    const { server, clock, client } = await setup({ onWrite: () => 'none' })
    open = []
    await client.write('note:1', edit('1', 'A'))
    await settle(clock)
    let stopped = false
    const stopping = client.stop().then(() => (stopped = true))
    await settle(clock)
    expect(stopped).toBe(false)
    server.push({ type: 'ack', ref: server.sent('write')[0]!.id })
    await settle(clock)
    await stopping
    expect(stopped).toBe(true)
    expect(await new WriteQueue(await openDovetailDB()).writes()).toEqual([])
  })

  it('waits in stop() for each queue read, so the host can close the database', async () => {
    const server = new FakeServer()
    const db = await openDovetailDB()
    let busy = 0
    // A queue whose reads take one macrotask, and that counts the reads in progress.
    const queue = new Proxy(new WriteQueue(db), {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown
        if (typeof value !== 'function') return value
        return async (...args: unknown[]) => {
          busy++
          try {
            await new Promise<void>(resolve => setImmediate(resolve))
            return await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args)
          } finally {
            busy--
          }
        }
      },
    })
    const connection = new Connection({
      transport: () => server.hub.connect(),
      clock: server.clock,
      network: server.network,
    })
    const client = new SyncClient({
      connection,
      sink: new MemorySink(),
      queue,
      locks: new FakeLocks(),
      channel: undefined,
      clock: server.clock,
    })
    await client.start()
    connection.connect()
    await settle(server.clock)
    // The open and the state listeners start a drain and a refresh. Stop at once.
    server.network.set('offline')
    server.network.set('online')
    await client.stop()
    expect(busy).toBe(0)
    db.close()
    await settle(server.clock)
  })

  it('does not start a backoff sleep after stop()', async () => {
    const server = new FakeServer({ onWrite: () => 'none' })
    let open = () => {}
    const gate = new Promise<void>(resolve => (open = resolve))
    // `attempted` waits until the test opens the gate, so stop() comes during it.
    const queue = new Proxy(new WriteQueue(await openDovetailDB()), {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown
        if (typeof value !== 'function') return value
        if (key !== 'attempted') return value.bind(target)
        return async (id: string) => {
          await gate
          return target.attempted(id)
        }
      },
    })
    const connection = new Connection({
      transport: () => server.hub.connect(),
      clock: server.clock,
      network: server.network,
      ackTimeout: 1000,
    })
    const client = new SyncClient({
      connection,
      sink: new MemorySink(),
      queue,
      locks: new FakeLocks(),
      channel: undefined,
      clock: server.clock,
      random: () => 1,
      backoff: { base: 10_000, max: 10_000 },
    })
    await client.start()
    connection.connect()
    await settle(server.clock)
    await client.write('note:1', edit('1', 'A'))
    await settle(server.clock, 1000)
    let stopped = false
    const stopping = client.stop().then(() => (stopped = true))
    open()
    await settle(server.clock)
    expect(stopped).toBe(true)
    await stopping
    connection.close()
  })

  it('maps a temporary id to the server id in the writes that wait for it', async () => {
    const { server, clock, client, sink } = await setup({
      onWrite: op =>
        op.op === 'upsert' && !Array.isArray(op.document.data) && op.document.data?.id === 'tmp-1'
          ? {
              ack: true,
              document: { data: { type: 'note', id: '41', attributes: { title: 'New' } } },
            }
          : { ack: true },
    })
    server.network.set('offline')
    await settle(clock)
    await client.write('note:1', edit('tmp-1', 'New'))
    await client.write('note:1', edit('tmp-1', 'Newer'))
    server.network.set('online')
    await settle(clock)
    expect(server.sent('write').map(w => w.op)).toEqual([edit('tmp-1', 'New'), edit('41', 'Newer')])
    expect(sink.title('41')).toBe('Newer')
    expect(sink.records.has('note:tmp-1')).toBe(false)
  })

  it('sends the server id in a write to a temporary id that the server already mapped', async () => {
    const { server, clock, client } = await setup({
      onWrite: op =>
        op.op === 'upsert' && !Array.isArray(op.document.data) && op.document.data?.id === 'tmp-1'
          ? { ack: true, document: { data: { type: 'note', id: '41', attributes: {} } } }
          : { ack: true },
    })
    await client.write('note:1', edit('tmp-1', 'New'))
    await settle(clock)
    await client.write('note:1', edit('tmp-1', 'Later'))
    await settle(clock)
    expect(server.sent('write').map(w => w.op)).toEqual([edit('tmp-1', 'New'), edit('41', 'Later')])
  })

  it('sends the server id in a write that comes while the leader handles the ack', async () => {
    const server = new FakeServer({
      onWrite: op =>
        op.op === 'upsert' && !Array.isArray(op.document.data) && op.document.data?.id === 'tmp-1'
          ? { ack: true, document: { data: { type: 'note', id: '41', attributes: {} } } }
          : { ack: true },
    })
    let late: Promise<string> | undefined
    const tab: { client?: SyncClient } = {}
    // A write comes after the queue remap, and before the ledger has the new id.
    const queue = new Proxy(new WriteQueue(await openDovetailDB()), {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown
        if (typeof value !== 'function') return value
        if (key !== 'remap') return value.bind(target)
        return async (map: ReadonlyMap<string, string>) => {
          await target.remap(map)
          late ??= tab.client?.write('note:1', edit('tmp-1', 'Late'))
          await late
        }
      },
    })
    const connection = new Connection({
      transport: () => server.hub.connect(),
      clock: server.clock,
      network: server.network,
    })
    const client = new SyncClient({
      connection,
      sink: new MemorySink(),
      queue,
      locks: new FakeLocks(),
      channel: undefined,
      clock: server.clock,
    })
    tab.client = client
    open = [client]
    await client.start()
    connection.connect()
    await settle(server.clock)
    await client.write('note:1', edit('tmp-1', 'New'))
    await settle(server.clock)
    expect(late).toBeDefined()
    expect(server.sent('write').map(w => w.op)).toEqual([edit('tmp-1', 'New'), edit('41', 'Late')])
  })

  it('keeps queued writes after a reload, and applies them again', async () => {
    const o = origin()
    const first = await o.tab()
    o.server.network.set('offline')
    await settle(o.clock)
    await first.client.write('note:1', edit('1', 'A'))
    await first.client.stop()
    const second = await o.tab()
    open = [second.client]
    await settle(o.clock)
    expect(second.client.state.queued).toBe(1)
    expect(second.sink.title('1')).toBe('A')
    o.server.network.set('online')
    await settle(o.clock)
    expect(o.server.sent('write')).toHaveLength(1)
    expect(second.client.state.queued).toBe(0)
  })

  it('after a retry and a second reject, puts back the newest store state, not the old base', async () => {
    const { server, clock, client, sink } = await setup({
      onWrite: () => ({ status: 422, errors: [] }),
    })
    sink.apply(edit('1', 'Old'))
    const id = await client.write('note:1', edit('1', 'Local'))
    await settle(clock)
    expect(sink.title('1')).toBe('Old')
    client.subscribe('note:1')
    await settle(clock)
    server.push({ type: 'feed', room: 'note:1', cursor: 'c1', ops: [edit('1', 'Newer')] })
    await settle(clock)
    await client.retry(id)
    await settle(clock)
    expect(sink.title('1')).toBe('Newer')
  })

  it('after a reload, a reject puts back the server state of the record', async () => {
    const o = origin({ onWrite: () => ({ status: 422, errors: [] }) })
    const first = await o.tab()
    first.sink.apply(edit('1', 'Server'))
    o.server.network.set('offline')
    await settle(o.clock)
    await first.client.write('note:1', edit('1', 'Local'))
    await first.client.stop()
    const second = await o.tab()
    open = [second.client]
    await settle(o.clock)
    expect(second.sink.title('1')).toBe('Local')
    o.server.network.set('online')
    await settle(o.clock)
    expect(second.client.state.deadLetters).toHaveLength(1)
    expect(second.sink.title('1')).toBe('Server')
  })

  it('leaves a room only when its last subscriber stops', async () => {
    const { server, clock, client } = await setup()
    const stopA = client.subscribe('note:1')
    const stopB = client.subscribe('note:1')
    await settle(clock)
    stopA()
    await settle(clock)
    expect(server.sent('leave')).toEqual([])
    server.push({ type: 'feed', room: 'note:1', cursor: 'c1', ops: [] })
    stopB()
    await settle(clock)
    expect(server.sent('leave')).toHaveLength(1)
    expect(server.sent('join')).toHaveLength(1)
  })

  it('puts the feed of a subscribed room in the store, through the ledger', async () => {
    const { server, clock, client, sink } = await setup()
    client.subscribe('note:1')
    await settle(clock)
    server.push({ type: 'feed', room: 'note:1', cursor: 'c1', ops: [edit('1', 'Server')] })
    await settle(clock)
    expect(sink.title('1')).toBe('Server')
  })

  it('keeps a rate-limited write in the queue, and sends it again after the backoff', async () => {
    let limited = 2
    const { server, clock, client } = await setup({
      onWrite: () => (limited-- > 0 ? { error: 'rate-limited' } : { ack: true }),
    })
    await client.write('note:1', edit('1', 'A'))
    await settle(clock)
    expect(client.state.queued).toBe(1)
    expect(client.state.deadLetters).toEqual([])
    await settle(clock, 1000)
    await settle(clock, 1000)
    expect(server.sent('write')).toHaveLength(3)
    expect(client.state.queued).toBe(0)
    expect(client.state.deadLetters).toEqual([])
  })

  /** Stops the subscription of `note:1` in `resetSetup`. */
  let leave = () => {}
  /** A server that answers each join with `since` with a reset, and a store with two rooms. */
  async function resetSetup(reload: SyncClientOptions['reload']) {
    const o = await setup(
      {
        onJoin: (room, since) =>
          since !== undefined && room === 'note:1'
            ? { cursor: 'c1764759600000044', reset: true }
            : { cursor: 'c5' },
        onWrite: () => 'none',
      },
      { reload },
    )
    leave = o.client.subscribe('note:1')
    o.client.subscribe('list:1')
    await settle(o.clock)
    o.server.push({
      type: 'feed',
      room: 'note:1',
      cursor: 'c6',
      ops: [edit('1', 'Old'), edit('2', 'Shared'), edit('3', 'Gone')],
    })
    o.server.push({ type: 'feed', room: 'list:1', cursor: 'c6', ops: [edit('2', 'Shared')] })
    await settle(o.clock)
    return o
  }

  it('loads a room again after a reset join, and rebases the pending changes on it', async () => {
    const rooms: string[] = []
    const { server, clock, client, sink, connection } = await resetSetup(async room => {
      rooms.push(room)
      return {
        documents: [
          { data: { type: 'note', id: '1', attributes: { title: 'Server', body: 'b' } } },
        ],
        complete: true,
      }
    })
    await client.write('note:1', edit('1', 'Local'))
    await settle(clock)
    server.peer.close(1011, 'restart')
    await settle(clock, 1000)
    expect(rooms).toEqual(['note:1'])
    expect(connection.cursor('note:1')).toBe('c1764759600000044')
    // The pending change stays on top of the loaded record.
    expect(sink.title('1')).toBe('Local')
    expect(sink.records.get('note:1')?.attributes?.['body']).toBe('b')
    // A record that the full set does not have goes, unless another room has it.
    expect(sink.records.has('note:3')).toBe(false)
    expect(sink.title('2')).toBe('Shared')
    // Let the write end, so stop() does not wait for its ack timeout.
    server.options.onWrite = () => ({ ack: true })
    await settle(clock, 5000)
    await settle(clock, 1000)
    expect(client.state.queued).toBe(0)
  })

  it('keeps a loaded record of a complete set, and drops the answer after the last unsubscribe', async () => {
    const finish: (() => void)[] = []
    const { server, clock, client, sink } = await resetSetup(
      () =>
        new Promise(resolve =>
          finish.push(() =>
            resolve({
              documents: [{ data: { type: 'note', id: '1', attributes: { title: 'Loaded' } } }],
              complete: true,
            }),
          ),
        ),
    )
    const stop = client.subscribe('note:1')
    server.peer.close(1011, 'restart')
    await settle(clock, 1000)
    finish[0]?.()
    await settle(clock)
    expect([...sink.records.keys()].sort()).toEqual(['note:1', 'note:2'])
    expect(sink.title('1')).toBe('Loaded')
    stop()
    sink.apply(edit('1', 'Local store'))
    server.peer.close(1011, 'restart')
    await settle(clock, 1000)
    leave()
    finish[1]?.()
    await settle(clock)
    expect(sink.title('1')).toBe('Local store')
  })

  it('keeps the records that the reload does not have when the set is not complete', async () => {
    const { server, clock, sink } = await resetSetup(async () => ({
      documents: [{ data: { type: 'note', id: '1', attributes: { title: 'Server' } } }],
    }))
    server.peer.close(1011, 'restart')
    await settle(clock, 1000)
    expect(sink.title('1')).toBe('Server')
    expect(sink.title('3')).toBe('Gone')
  })

  it('applies the feed that comes during a reload after the reload', async () => {
    let finish: (title: string) => void = () => {}
    const { server, clock, sink } = await resetSetup(
      () =>
        new Promise(resolve => {
          finish = title =>
            resolve({ documents: [{ data: { type: 'note', id: '1', attributes: { title } } }] })
        }),
    )
    server.peer.close(1011, 'restart')
    await settle(clock, 1000)
    server.push({
      type: 'feed',
      room: 'note:1',
      cursor: 'c1764759600000045',
      ops: [edit('1', 'Newer')],
    })
    await settle(clock)
    finish('Older')
    await settle(clock)
    expect(sink.title('1')).toBe('Newer')
  })

  it('drops the answer of a reload when a later reset started a new one', async () => {
    const finish: ((title: string) => void)[] = []
    const { server, clock, sink } = await resetSetup(
      () =>
        new Promise(resolve =>
          finish.push(title =>
            resolve({ documents: [{ data: { type: 'note', id: '1', attributes: { title } } }] }),
          ),
        ),
    )
    for (let i = 0; i < 2; i++) {
      server.peer.close(1011, 'restart')
      await settle(clock, 1000)
    }
    expect(finish).toHaveLength(2)
    finish[1]?.('Second')
    await settle(clock)
    finish[0]?.('First')
    await settle(clock)
    expect(sink.title('1')).toBe('Second')
  })

  it('does not wait in stop() for a reload that does not end', async () => {
    let finish: () => void = () => {}
    const { server, clock, client, sink } = await resetSetup(
      () =>
        new Promise(resolve => {
          finish = () =>
            resolve({
              documents: [{ data: { type: 'note', id: '1', attributes: { title: 'Late' } } }],
            })
        }),
    )
    server.peer.close(1011, 'restart')
    await settle(clock, 1000)
    let stopped = false
    void client.stop().then(() => (stopped = true))
    await settle(clock)
    expect(stopped).toBe(true)
    finish()
    await settle(clock)
    expect(sink.title('1')).toBe('Old')
  })

  /** Two resets of `note:1`, each with a reload that waits. `between` is the feed between them. */
  async function twoReloads(between: Record<string, string> = {}) {
    const reloads: { answer(title: string): void; fail(): void }[] = []
    const o = await resetSetup(
      () =>
        new Promise((resolve, reject) =>
          reloads.push({
            answer: title => {
              const note = (id: string) => ({ data: { type: 'note', id, attributes: { title } } })
              resolve({ documents: [note('1'), note('4')] })
            },
            fail: () => reject(new Error('offline')),
          }),
        ),
    )
    const feed = (id: string, title: string) =>
      o.server.push({ type: 'feed', room: 'note:1', cursor: 'c7', ops: [edit(id, title)] })
    for (let i = 0; i < 2; i++) {
      if (i === 1) for (const [id, title] of Object.entries(between)) feed(id, title)
      await settle(o.clock)
      o.server.peer.close(1011, 'restart')
      await settle(o.clock, 1000)
    }
    const [first, second] = reloads
    if (!first || !second) throw new Error('there are not two reloads')
    return { ...o, first, second, feed }
  }

  it('keeps the answer of the first of two reloads when the second one fails', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { clock, sink, first, second, feed } = await twoReloads()
    first.answer('First')
    await settle(clock)
    expect(sink.title('1')).toBe('First')
    feed('3', 'Feed')
    second.fail()
    await settle(clock)
    expect([sink.title('1'), sink.title('3')]).toEqual(['First', 'Feed'])
    expect(errors).toHaveBeenCalledWith(new Error('offline'))
    errors.mockRestore()
  })

  it('takes the first answer after the second reload failed', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { clock, sink, first, second } = await twoReloads()
    second.fail()
    await settle(clock)
    first.answer('First')
    await settle(clock)
    expect([sink.title('1'), sink.title('4')]).toEqual(['First', 'First'])
    errors.mockRestore()
  })

  it('gives the feed to the store after the newest reload, when an older one still waits', async () => {
    const { clock, sink, first, second, feed } = await twoReloads()
    feed('3', 'Feed')
    second.answer('Second')
    await settle(clock)
    expect([sink.title('1'), sink.title('3')]).toEqual(['Second', 'Feed'])
    feed('1', 'Later')
    first.answer('First')
    await settle(clock)
    expect(sink.title('1')).toBe('Later')
  })

  it('gives the feed that comes after a failed reload to the store after the older answer', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { clock, sink, first, second, feed } = await twoReloads()
    second.fail()
    await settle(clock)
    feed('1', 'Later')
    await settle(clock)
    first.answer('First')
    await settle(clock)
    expect([sink.title('1'), sink.title('4')]).toEqual(['Later', 'First'])
    errors.mockRestore()
  })

  it.each([
    ['the first one answers, then the second one fails', ['first', 'second']],
    ['the second one fails, then the first one answers', ['second', 'first']],
  ] as const)('keeps the feed between two resets when %s', async (_name, order) => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { clock, sink, first, second } = await twoReloads({ 1: 'Between', 3: 'Between' })
    for (const turn of order) {
      if (turn === 'first') first.answer('First')
      else second.fail()
      await settle(clock)
    }
    expect([sink.title('1'), sink.title('3')]).toEqual(['Between', 'Between'])
    expect(sink.title('4')).toBe('First')
    errors.mockRestore()
  })

  it.each([
    ['the second one answers, then the first one fails', ['second', 'first']],
    ['the first one fails, then the second one answers', ['first', 'second']],
  ] as const)('keeps the feed between two resets when %s', async (_name, order) => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { clock, sink, first, second } = await twoReloads({ 1: 'Between', 3: 'Between' })
    for (const turn of order) {
      if (turn === 'second') second.answer('Second')
      else first.fail()
      await settle(clock)
    }
    // The second answer is newer than the feed, and it does not have record 3.
    expect([sink.title('1'), sink.title('3')]).toEqual(['Second', 'Between'])
    errors.mockRestore()
  })

  it('gives the feed that waits to the store at the last unsubscribe, and not later', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { clock, sink, first, second, feed } = await twoReloads()
    feed('1', 'Feed')
    await settle(clock)
    leave()
    expect(sink.title('1')).toBe('Feed')
    sink.apply(edit('1', 'Newer'))
    second.fail()
    first.answer('First')
    await settle(clock)
    expect(sink.title('1')).toBe('Newer')
    errors.mockRestore()
  })

  it('rolls back a write that the queue cannot store', async () => {
    const queue = new WriteQueue(await openDovetailDB())
    const { client, sink } = await setup({}, { queue })
    sink.apply(edit('1', 'Server'))
    queue.add = () => Promise.reject(new Error('the disk is full'))
    await expect(client.write('note:1', edit('1', 'A'))).rejects.toThrow('the disk is full')
    expect(sink.title('1')).toBe('Server')
    expect(client.ledger.pending).toBe(0)
  })

  it('sends the writes when a state listener throws, and calls the other listeners', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { server, clock, client } = await setup()
    const queued: number[] = []
    client.onChange(() => {
      throw new Error('bad listener')
    })
    client.onChange(state => queued.push(state.queued))
    await client.write('note:1', edit('1', 'A'))
    await client.write('note:1', edit('2', 'B'))
    await settle(clock)
    expect(server.sent('write')).toHaveLength(2)
    expect(queued.at(-1)).toBe(0)
    expect(errors).toHaveBeenCalledWith(new Error('bad listener'))
    errors.mockRestore()
  })

  it('calls the state listeners', async () => {
    const { server, clock, client } = await setup()
    const states: SyncState[] = []
    client.onChange(state => states.push(state))
    server.network.set('offline')
    await settle(clock)
    expect(states.at(-1)).toEqual(expect.objectContaining({ online: false, connection: 'offline' }))
  })
})

describe('SyncClient in two tabs', () => {
  let uninstall = () => {}
  let open: SyncClient[] = []
  beforeEach(() => (uninstall = installFakeIndexedDB()))
  afterEach(async () => {
    await Promise.all(open.map(client => client.stop()))
    open = []
    uninstall()
  })

  it('has one leader; the leader sends the writes of the follower', async () => {
    const o = origin()
    const a = await o.tab()
    const b = await o.tab()
    open = o.tabs
    await settle(o.clock)
    expect([a.client.state.leader, b.client.state.leader]).toEqual([true, false])
    await b.client.write('note:1', edit('1', 'From B'))
    await settle(o.clock)
    expect(o.server.sent('write')).toHaveLength(1)
    expect(b.client.state.queued).toBe(0)
    expect(b.sink.title('1')).toBe('From B')
  })

  it('shows the write of a follower in the leader and in the other tabs', async () => {
    const o = origin()
    const a = await o.tab()
    const b = await o.tab()
    const c = await o.tab()
    open = o.tabs
    await settle(o.clock)
    await b.client.write('note:1', edit('1', 'From B'))
    await settle(o.clock)
    expect(a.sink.title('1')).toBe('From B')
    expect(c.sink.title('1')).toBe('From B')
  })

  it('shows the ack document of a follower write in the leader and in the other tabs', async () => {
    const o = origin({
      onWrite: () => ({
        ack: true,
        document: { data: { type: 'note', id: '41', attributes: { title: 'Server' } } },
      }),
    })
    const a = await o.tab()
    const b = await o.tab()
    const c = await o.tab()
    open = o.tabs
    await settle(o.clock)
    await b.client.write('note:1', edit('tmp-1', 'New'))
    await settle(o.clock)
    for (const tab of [a, b, c]) {
      expect(tab.sink.title('41')).toBe('Server')
      expect(tab.sink.records.has('note:tmp-1')).toBe(false)
    }
  })

  it('tells the follower about a reject, so it rolls back', async () => {
    const o = origin({ onWrite: () => ({ status: 422, errors: [] }) })
    await o.tab()
    const b = await o.tab()
    open = o.tabs
    await settle(o.clock)
    const id = await b.client.write('note:1', edit('tmp-1', 'x'))
    await settle(o.clock)
    expect(b.sink.records.has('note:tmp-1')).toBe(false)
    expect(b.client.state.deadLetters.map(d => d.id)).toEqual([id])
    expect(b.client.state.errors.map(e => e.id)).toEqual([id])
  })

  it('takes an answer that comes while a new tab reads the queue', async () => {
    const o = origin({ onWrite: () => 'none' })
    const a = await o.tab()
    await settle(o.clock)
    await a.client.write('note:1', edit('1', 'A'))
    await settle(o.clock)
    const queue = new WriteQueue(await openDovetailDB())
    const read = queue.writes.bind(queue)
    let first = true
    queue.writes = async () => {
      const writes = await read()
      if (first) {
        first = false
        // The leader gets the ack after this tab read the queue.
        const [write] = o.server.sent('write')
        o.server.push({ type: 'ack', ref: write?.id ?? '' })
        await settle(o.clock)
      }
      return writes
    }
    const b = await o.tab({ queue })
    open = o.tabs
    await settle(o.clock)
    expect(a.client.state.queued).toBe(0)
    expect(b.client.ledger.pending).toBe(0)
    expect(b.sink.title('1')).toBe('A')
  })

  it('makes the follower the leader when the leader tab closes', async () => {
    const o = origin()
    const a = await o.tab()
    const b = await o.tab()
    open = [b.client]
    await settle(o.clock)
    await a.client.stop()
    await settle(o.clock)
    expect(b.client.state.leader).toBe(true)
    await b.client.write('note:1', edit('1', 'B'))
    await settle(o.clock)
    expect(o.server.sent('write')).toHaveLength(1)
  })
})
