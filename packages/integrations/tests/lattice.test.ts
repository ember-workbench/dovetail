import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PresencePeer } from '@dovetail-ts/core'
import type { JsonObject, JsonValue } from '@dovetail-ts/protocol'
import {
  boardMove,
  cellPresence,
  latticeBridge,
  latticeRoom,
  latticeServerBridge,
  liveRows,
  mapSource,
  parseLatticeRoom,
  setCell,
} from '../src/lattice.ts'
import type {
  CollabSessionLike,
  LatticeTransaction,
  RowsRequestLike,
  SharedMapLike,
} from '../src/lattice.ts'
import { until, world } from './world.ts'

let current: ReturnType<typeof world> | undefined
afterEach(() => current?.close())

type Row = { id: string; title: string }

/** A DataSource as `warpDriveDataSource` of `@ember-lattice/data-warp-drive` makes it. */
function source(rows: Row[]) {
  return {
    capabilities: { sort: true, filter: true, count: true, transactions: false, push: false },
    getRowId: (row: Row) => row.id,
    async getRows(_request: RowsRequestLike, _signal: AbortSignal) {
      return { rows, count: rows.length }
    },
  }
}

const request: RowsRequestLike = {}

describe('live rows', () => {
  it('gives the store feed of a room to the grid as transactions', async () => {
    const w = (current = world())
    const connection = w.connection()
    connection.connect()
    const rows = liveRows(source([{ id: '1', title: 'Plan' }]), {
      connection,
      room: 'notes',
      type: 'note',
      rowOf: resource => ({ id: resource.id, title: String(resource.attributes?.['title']) }),
    })
    expect(rows.capabilities.push).toBe(true)
    expect(rows.capabilities.sort).toBe(true)
    const { rows: loaded } = await rows.getRows(request, new AbortController().signal)
    expect(loaded).toEqual([{ id: '1', title: 'Plan' }])

    const txs: LatticeTransaction<Row>[] = []
    const stop = rows.subscribe((tx: LatticeTransaction<Row>) => txs.push(tx))
    await until(() => connection.isOpen)
    await connection.ping()
    const note = (id: string, title: string) => ({
      data: { type: 'note', id, attributes: { title } },
    })
    w.server.publish('notes', note('1', 'Plan B'))
    w.server.publish('notes', note('2', 'New'))
    w.server.publish('notes', { data: { type: 'person', id: '9', attributes: {} } })
    w.server.remove('notes', { type: 'note', id: '1' })
    await until(() => txs.length === 3)
    expect(txs).toEqual([
      { v: 1, update: [{ id: '1', title: 'Plan B' }] },
      { v: 1, add: [{ id: '2', title: 'New' }] },
      { v: 1, remove: ['1'] },
    ])
    stop()
    expect(connection.rooms).toEqual([])
  })
})

describe('live rows of a record that comes back, and of two grids', () => {
  async function live() {
    const w = (current = world())
    const connection = w.connection()
    connection.connect()
    const rows = liveRows(source([{ id: '1', title: 'Plan' }]), {
      connection,
      room: 'notes',
      type: 'note',
      rowOf: resource => ({ id: resource.id, title: String(resource.attributes?.['title']) }),
    })
    await rows.getRows(request, new AbortController().signal)
    const publish = (id: string, title: string) =>
      w.server.publish('notes', { data: { type: 'note', id, attributes: { title } } })
    const listen = () => {
      const txs: LatticeTransaction<Row>[] = []
      return { txs, stop: rows.subscribe((tx: LatticeTransaction<Row>) => txs.push(tx)) }
    }
    const ready = async () => {
      await until(() => connection.isOpen)
      await connection.ping()
    }
    return { w, connection, publish, listen, ready }
  }

  it('adds a row again after its delete', async () => {
    const { w, publish, listen, ready } = await live()
    const { txs } = listen()
    await ready()
    w.server.remove('notes', { type: 'note', id: '1' })
    publish('1', 'Back')
    publish('1', 'Back again')
    await until(() => txs.length === 3)
    expect(txs).toEqual([
      { v: 1, remove: ['1'] },
      { v: 1, add: [{ id: '1', title: 'Back' }] },
      { v: 1, update: [{ id: '1', title: 'Back again' }] },
    ])
  })

  it('reads each document of the feed: a list, no data, and other types', async () => {
    const { w, listen, ready } = await live()
    const { txs } = listen()
    await ready()
    w.server.remove('notes', { type: 'person', id: '1' })
    w.server.publish('notes', { data: null })
    const note = (id: string) => ({ type: 'note', id, attributes: { title: 'T' } })
    w.server.publish('notes', { data: [note('1'), { type: 'person', id: '9' }, note('2')] })
    await until(() => txs.length === 1)
    expect(txs).toEqual([
      { v: 1, update: [{ id: '1', title: 'T' }], add: [{ id: '2', title: 'T' }] },
    ])
  })

  it('gives the same transactions to each subscriber, until it stops', async () => {
    const { connection, publish, listen, ready } = await live()
    const one = listen()
    const two = listen()
    await ready()
    publish('2', 'New')
    await until(() => one.txs.length === 1 && two.txs.length === 1)
    expect(one.txs).toEqual([{ v: 1, add: [{ id: '2', title: 'New' }] }])
    expect(two.txs).toEqual(one.txs)
    one.stop()
    one.stop()
    expect(connection.rooms).toEqual(['notes'])
    publish('2', 'Newer')
    await until(() => two.txs.length === 2)
    expect(two.txs[1]).toEqual({ v: 1, update: [{ id: '2', title: 'Newer' }] })
    expect(one.txs).toHaveLength(1)
    two.stop()
    expect(connection.rooms).toEqual([])
  })
})

describe('live rows and the store', () => {
  it('reads the row after each feed listener ran, also the store push of a later listener', async () => {
    const w = (current = world())
    const connection = w.connection()
    connection.connect()
    const store = new Map<string, Row>()
    const rows = liveRows(source([]), {
      connection,
      room: 'notes',
      type: 'note',
      rowOf: resource => store.get(resource.id)!,
    })
    const txs: LatticeTransaction<Row>[] = []
    const stop = rows.subscribe((tx: LatticeTransaction<Row>) => txs.push(tx))
    // The store feed of the host, registered after the grid.
    const stopStore = connection.onFeed('notes', feed => {
      for (const op of feed.ops)
        if (op.op === 'upsert' && op.document.data && !Array.isArray(op.document.data))
          store.set(op.document.data.id, { id: op.document.data.id, title: 'stored' })
    })
    await until(() => connection.isOpen)
    await connection.ping()
    w.server.publish('notes', { data: { type: 'note', id: '7', attributes: {} } })
    await until(() => txs.length === 1)
    expect(txs).toEqual([{ v: 1, add: [{ id: '7', title: 'stored' }] }])
    stop()
    stopStore()
  })
})

describe('presence on cells', () => {
  const peer = (id: string, extra: JsonObject): PresencePeer => ({
    clientId: `s-${id}`,
    user: { id, name: id, color: '#123456' },
    status: 'online',
    typing: false,
    pointer: null,
    extra,
  })

  it('groups the peers by the cell that they edit, and skips a cell that is not valid', () => {
    const ana = peer('ana', { cell: { row: 'r1', col: 'title' } })
    const ben = peer('ben', { cell: { row: 'r1', col: 'title' } })
    const cy = peer('cy', { cell: { sheet: 's1', row: 'r2', col: 'b' } })
    const bad = [
      peer('d', { cell: { row: 1, col: 'title' } }),
      peer('e', { cell: 'r1:title' }),
      peer('f', { cell: null }),
      peer('g', {}),
      peer('h', { cell: { sheet: 1, row: 'r1', col: 'title' } }),
    ]
    const cells = cellPresence([ana, ben, cy, ...bad])
    expect([...cells.keys()]).toEqual(['\u0000r1\u0000title', 's1\u0000r2\u0000b'])
    expect(cells.get('\u0000r1\u0000title')).toEqual([ana, ben])
  })

  it('sets the cell of the local user', () => {
    const sets: JsonObject[] = []
    const presence = { set: (fields: JsonObject) => void sets.push(fields) }
    setCell(presence, { row: 'r1', col: 'title' })
    setCell(presence, null)
    expect(sets).toEqual([{ cell: { row: 'r1', col: 'title' } }, { cell: null }])
  })
})

/**
 * A doc server as `createDocServer` of `@ember-lattice/server` acts on the wire: a join gets a
 * snapshot, and a submit sends the ops to each client of the doc, the sender too.
 */
function fakeDocServer() {
  const conns = new Set<(message: unknown) => void>()
  let seq = 0
  return {
    closed: 0,
    connect(send: (message: unknown) => void) {
      conns.add(send)
      return {
        receive: async (input: unknown) => {
          const m = input as { type: string; docId: string; clientId: string; opId: string }
          if (m.type === 'join')
            send({ v: 1, type: 'snapshot', docId: m.docId, seq, doc: { sheets: [] } })
          if (m.type === 'submit') {
            seq++
            for (const to of conns)
              to({
                v: 1,
                type: 'ops',
                docId: m.docId,
                seq,
                clientId: m.clientId,
                opId: m.opId,
                ops: [],
                changes: [],
              })
          }
        },
        close: () => {
          conns.delete(send)
          this.closed++
        },
      }
    },
  }
}

/** The part of a Lattice `CollabSession` that the bridge calls, as a record of the calls. */
function fakeSession(transport: { send(message: unknown): void }, docId: string, clientId: string) {
  const calls: string[] = []
  const received: { type: string }[] = []
  const session: CollabSessionLike = {
    open() {
      calls.push('open')
      transport.send({ v: 1, type: 'join', docId, clientId, sinceSeq: null })
    },
    close: () => void calls.push('close'),
    receive: message => void received.push(message as { type: string }),
  }
  return { session, calls, received }
}

describe('the Lattice transport bridge', () => {
  it('tunnels the collab messages of each client in its own Dovetail room', async () => {
    const docs = fakeDocServer()
    const holder: { bridge?: ReturnType<typeof latticeServerBridge> } = {}
    const w = (current = world({
      handleWrite: write => holder.bridge!.handleWrite(write),
      onSessionEnd: session => holder.bridge!.onSessionEnd(session),
    }))
    holder.bridge = latticeServerBridge({ docServer: docs, server: w.server })

    const clients = ['c1', 'c2'].map(clientId => {
      const connection = w.connection()
      connection.connect()
      const bridge = latticeBridge(connection, latticeRoom('sheet-1', clientId))
      const fake = fakeSession(bridge, 'sheet-1', clientId)
      const stop = bridge.attach(fake.session)
      return { connection, bridge, stop, ...fake }
    })
    const [one, two] = clients as [(typeof clients)[0], (typeof clients)[0]]
    await until(() => one.received.length === 1 && two.received.length === 1)
    expect(one.calls).toEqual(['open'])
    expect(one.received).toEqual([
      { v: 1, type: 'snapshot', docId: 'sheet-1', seq: 0, doc: { sheets: [] } },
    ])

    one.bridge.send({
      v: 1,
      type: 'submit',
      docId: 'sheet-1',
      clientId: 'c1',
      opId: 'o1',
      baseSeq: 0,
      ops: [],
    })
    await until(() => one.received.length === 2 && two.received.length === 2)
    expect(two.received[1]).toMatchObject({ type: 'ops', clientId: 'c1', opId: 'o1' })

    // Offline, the session closes. Back online, it joins the room and opens again.
    // The end of each Dovetail session closes its Lattice connection.
    w.network.set('offline')
    await until(() => one.calls.length === 2 && docs.closed === 2)
    expect(one.calls).toEqual(['open', 'close'])
    w.network.set('online')
    // The room replays the fed copy of the submit, then the new Lattice connection sends a snapshot.
    await until(() => one.calls.length === 3 && one.received.length === 4)
    expect(one.received.map(m => m.type)).toEqual(['snapshot', 'ops', 'submit', 'snapshot'])
    expect(one.calls).toEqual(['open', 'close', 'open'])

    for (const client of clients) client.stop()
    holder.bridge.close(latticeRoom('sheet-1', 'c1'))
    expect(docs.closed).toBe(3)
  })

  it('drops a message while the connection is not open: the session sends it again', async () => {
    const w = (current = world())
    const connection = w.connection()
    const writes = vi.spyOn(connection, 'write')
    latticeBridge(connection, latticeRoom('sheet-1', 'c1')).send({ type: 'join' })
    expect(writes).not.toHaveBeenCalled()
  })

  it('closes the Lattice connection of a session at its end, but not one that a newer session uses', async () => {
    const docs = fakeDocServer()
    const bridge = latticeServerBridge({ docServer: docs, server: { publish: () => '1' } })
    const join = (clientId: string, session: string) =>
      bridge.handleWrite({
        session,
        room: latticeRoom('sheet-1', clientId),
        op: {
          op: 'upsert' as const,
          document: {
            data: {
              type: 'lattice-message',
              id: 'm1',
              attributes: {
                message: { v: 1, type: 'join', docId: 'sheet-1', clientId, sinceSeq: null },
              },
            },
          },
        },
      })
    await join('c1', 's1')
    await join('c2', 's2')
    bridge.onSessionEnd({ id: 's1', rooms: [latticeRoom('sheet-1', 'c1')] })
    expect(docs.closed).toBe(1)
    // A reconnect of c2 can write before the end of its old session arrives.
    await join('c2', 's3')
    bridge.onSessionEnd({ id: 's2', rooms: [latticeRoom('sheet-1', 'c2')] })
    expect(docs.closed).toBe(1)
    // The server calls the hook with no receiver.
    const { onSessionEnd } = bridge
    onSessionEnd({ id: 's3', rooms: [latticeRoom('sheet-1', 'c2'), 'notes'] })
    expect(docs.closed).toBe(2)
  })

  it('refuses a message for another doc or another client than the room', async () => {
    const received: unknown[] = []
    const bridge = latticeServerBridge({
      docServer: {
        connect: () => ({
          receive: async (input: unknown) => void received.push(input),
          close() {},
        }),
      },
      server: { publish: () => '1' },
    })
    const write = (message: JsonObject) => ({
      session: 's1',
      room: latticeRoom('sheet-1', 'c1'),
      op: {
        op: 'upsert' as const,
        document: { data: { type: 'lattice-message', id: 'm1', attributes: { message } } },
      },
    })
    const join = { v: 1, type: 'join', docId: 'sheet-1', clientId: 'c1', sinceSeq: null }
    const presence = {
      v: 1,
      type: 'presence',
      docId: 'sheet-1',
      cursor: null,
      selection: null,
      editing: null,
    }
    for (const message of [
      { ...join, docId: 'payroll' },
      { ...join, clientId: 'c2' },
      { ...presence, docId: 'payroll' },
      { ...join, docId: 7 },
      'join',
    ])
      expect(await bridge.handleWrite(write(message as JsonObject))).toMatchObject({
        ok: false,
        status: 403,
      })
    expect(received).toEqual([])
    expect(await bridge.handleWrite(write(join))).toEqual({ ok: true })
    expect(await bridge.handleWrite(write(presence))).toEqual({ ok: true })
    expect(received).toEqual([join, presence])
  })

  it('names each client room one way only, and parses it for authorize (S8)', async () => {
    expect(() => latticeRoom('a:b', 'c')).toThrow(/:/)
    expect(() => latticeRoom('a', 'b:c')).toThrow(/:/)
    expect(parseLatticeRoom(latticeRoom('sheet-1', 'c1'))).toEqual({
      docId: 'sheet-1',
      clientId: 'c1',
    })
    expect(parseLatticeRoom('lattice:a:b:c')).toBeNull()
    expect(parseLatticeRoom('lattice:a')).toBeNull()
    expect(parseLatticeRoom('note:1')).toBeNull()
    // A host that allows the doc `a` would allow the room `lattice:a:b:c`: the bridge refuses it.
    const bridge = latticeServerBridge({
      docServer: { connect: () => ({ receive: async () => {}, close() {} }) },
      server: { publish: () => '1' },
    })
    const presence = {
      v: 1,
      type: 'presence',
      docId: 'a:b',
      cursor: null,
      selection: null,
      editing: null,
    }
    const result = await bridge.handleWrite({
      session: 's1',
      room: 'lattice:a:b:c',
      op: {
        op: 'upsert' as const,
        document: {
          data: { type: 'lattice-message', id: 'm1', attributes: { message: presence } },
        },
      },
    })
    expect(result).toMatchObject({ ok: false, status: 403 })
  })

  it('gives the other writes to `next`, and refuses a Lattice message in another room', async () => {
    const docs = fakeDocServer()
    const seen: string[] = []
    const bridge = latticeServerBridge({
      docServer: docs,
      server: { publish: () => '1' },
      next: write => {
        seen.push(write.room)
        return { ok: true }
      },
    })
    const message = (room: string) => ({
      user: null,
      session: 's1',
      room,
      op: {
        op: 'upsert' as const,
        document: { data: { type: 'lattice-message', id: 'm1', attributes: { message: {} } } },
      },
    })
    expect(await bridge.handleWrite(message('notes'))).toMatchObject({ ok: false, status: 403 })
    expect(
      await bridge.handleWrite({
        ...message('notes'),
        op: { op: 'delete', ref: { type: 'note', id: '1' } },
      }),
    ).toEqual({ ok: true })
    expect(seen).toEqual(['notes'])
  })
})

/** A SharedMap in memory, as the Yjs engine gives it. `remote` changes it as a peer does. */
function sharedMap() {
  const values = new Map<string, JsonValue>()
  const listeners = new Set<(keys: string[], origin: unknown) => void>()
  const emit = (key: string, origin: unknown) => {
    for (const listener of [...listeners]) listener([key], origin)
  }
  const origins: unknown[] = []
  const map: SharedMapLike = {
    get: key => values.get(key),
    set: (key, value, origin) => {
      values.set(key, value)
      origins.push(origin)
      emit(key, origin)
    },
    delete: (key, origin) => {
      values.delete(key)
      origins.push(origin)
      emit(key, origin)
    },
    entries: () => [...values.entries()],
    onChange: listener => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  return {
    map,
    origins,
    remote: (key: string, value: JsonValue | undefined) =>
      value === undefined ? map.delete(key, 'peer') : map.set(key, value, 'peer'),
  }
}

type Issue = { id: string; title: string; status: string; rank: number }

/** The issue of an entry. A value from a peer is not trusted, so it checks each field. */
const issueOf = (id: string, value: JsonValue): Issue | undefined => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const { title, status, rank } = value
  if (typeof title !== 'string' || typeof status !== 'string' || typeof rank !== 'number')
    return undefined
  return { id, title, status, rank }
}
const issueValue = ({ title, status, rank }: Issue): JsonValue => ({ title, status, rank })
const byRank = (a: Issue, b: Issue) => a.rank - b.rank

const pageOf = (start: number, end: number) => ({ range: { start, end } })

describe('a data source on a shared map', () => {
  it('gives the valid entries as rows, in id order, a page at a time', async () => {
    const { map, remote } = sharedMap()
    remote('b', { title: 'Two', status: 'todo', rank: 0 })
    remote('a', { title: 'One', status: 'todo', rank: 1 })
    remote('x', { title: 7 })
    const source = mapSource(map, { rowOf: issueOf, valueOf: issueValue })
    expect(source.capabilities).toEqual({
      sort: false,
      filter: false,
      group: false,
      aggregate: false,
      pivot: false,
      tree: false,
      count: true,
      transactions: true,
      push: true,
    })
    expect(source.rows().map(row => row.id)).toEqual(['a', 'b'])
    expect(source.getRowId({ id: 'a', title: '', status: '', rank: 0 })).toBe('a')
    const signal = new AbortController().signal
    expect(await source.getRows(pageOf(1, 5), signal)).toEqual({
      rows: [{ id: 'b', title: 'Two', status: 'todo', rank: 0 }],
      count: 2,
    })
    expect((await source.getRows({}, signal)).rows).toHaveLength(2)
    const aborted = new AbortController()
    aborted.abort()
    await expect(source.getRows({}, aborted.signal)).rejects.toThrow()
    // A compare function orders the rows. The id orders two equal rows, so each peer has one order.
    remote('c', { title: 'Three', status: 'todo', rank: 0 })
    const ranked = mapSource(map, { rowOf: issueOf, valueOf: issueValue, compare: byRank })
    expect(ranked.rows().map(row => row.id)).toEqual(['b', 'c', 'a'])
    remote('0', { title: 'Last in the map', status: 'todo', rank: 0 })
    expect(ranked.rows().map(row => row.id)).toEqual(['0', 'b', 'c', 'a'])
    expect((await ranked.getRows(pageOf(1, 3), signal)).rows.map(row => row.id)).toEqual(['b', 'c'])
    expect((await ranked.getRows({ range: { start: 2 } }, signal)).rows).toHaveLength(2)
  })

  it('gives each change of the map to a subscriber as a transaction', () => {
    const { map, remote } = sharedMap()
    remote('a', { title: 'One', status: 'todo', rank: 0 })
    remote('bad', 'not an issue')
    const source = mapSource(map, { rowOf: issueOf, valueOf: issueValue })
    const txs: LatticeTransaction<Issue>[] = []
    const stop = source.subscribe(tx => txs.push(tx))
    remote('a', { title: 'One B', status: 'todo', rank: 0 })
    remote('b', { title: 'Two', status: 'done', rank: 0 })
    // A value that is not valid removes the row, and an entry that was never a row is no change.
    remote('a', { title: null })
    remote('bad', 'still not an issue')
    remote('b', undefined)
    remote('b', { title: 'Back', status: 'done', rank: 0 })
    stop()
    remote('c', { title: 'Late', status: 'todo', rank: 0 })
    expect(txs).toEqual([
      { v: 1, update: [{ id: 'a', title: 'One B', status: 'todo', rank: 0 }] },
      { v: 1, add: [{ id: 'b', title: 'Two', status: 'done', rank: 0 }] },
      { v: 1, remove: ['a'] },
      { v: 1, remove: ['b'] },
      { v: 1, add: [{ id: 'b', title: 'Back', status: 'done', rank: 0 }] },
    ])
  })

  it('writes each edit back into the map, with the origin of the source', async () => {
    const { map, remote, origins } = sharedMap()
    remote('a', { title: 'One', status: 'todo', rank: 0 })
    const source = mapSource(map, { rowOf: issueOf, valueOf: issueValue, origin: 'me' })
    const result = await source.mutate([
      { type: 'update', id: 'a', changes: { title: 'One B' } },
      { type: 'add', row: { id: 'b', title: 'Two', status: 'todo', rank: 1 } },
      { type: 'add', row: { id: 'a', title: 'Copy', status: 'todo', rank: 2 } },
      { type: 'update', id: 'zz', changes: { title: 'None' } },
      { type: 'remove', id: 'zz' },
      { type: 'remove', id: 'b' },
    ])
    expect(result.results).toEqual([
      { status: 'ok', id: 'a', row: { id: 'a', title: 'One B', status: 'todo', rank: 0 } },
      { status: 'ok', id: 'b', row: { id: 'b', title: 'Two', status: 'todo', rank: 1 } },
      { status: 'error', id: 'a', message: 'a row with the id a exists' },
      { status: 'error', id: 'zz', message: 'no row with the id zz' },
      { status: 'error', id: 'zz', message: 'no row with the id zz' },
      { status: 'ok', id: 'b' },
    ])
    // An add and a remove of `b` in one batch is no change of the rows.
    expect(result.transaction).toEqual({
      v: 1,
      update: [{ id: 'a', title: 'One B', status: 'todo', rank: 0 }],
    })
    expect(map.entries()).toEqual([['a', { title: 'One B', status: 'todo', rank: 0 }]])
    expect(origins.slice(1)).toEqual(['me', 'me', 'me'])
  })

  it('gives a transaction that changes the old rows into the new rows, in the Lattice order', async () => {
    const { map, remote } = sharedMap()
    remote('a', { title: 'One', status: 'todo', rank: 0 })
    remote('c', { title: 'Three', status: 'todo', rank: 2 })
    const source = mapSource(map, { rowOf: issueOf, valueOf: issueValue })
    const before = source.rows()
    const { transaction } = await source.mutate([
      { type: 'add', row: { id: 'b', title: 'Two', status: 'todo', rank: 1 } },
      { type: 'update', id: 'b', changes: { title: 'Two B' } },
      { type: 'update', id: 'a', changes: { title: 'One B' } },
      { type: 'remove', id: 'a' },
      { type: 'remove', id: 'c' },
      { type: 'add', row: { id: 'c', title: 'Three B', status: 'done', rank: 2 } },
    ])
    // The order of `applyTransaction` of `@ember-lattice/data`: remove, then update, then add.
    const removed = new Set(transaction.remove ?? [])
    const updates = new Map((transaction.update ?? []).map(row => [row.id, row]))
    const after = [
      ...before.filter(row => !removed.has(row.id)).map(row => updates.get(row.id) ?? row),
      ...(transaction.add ?? []),
    ].sort((x, y) => (x.id < y.id ? -1 : 1))
    expect(after).toEqual(source.rows())
  })

  it('refuses an edit that does not give a valid row, and does not change the map', async () => {
    const { map, remote } = sharedMap()
    remote('a', { title: 'One', status: 'todo', rank: 0 })
    const source = mapSource(map, { rowOf: issueOf, valueOf: issueValue })
    const txs: LatticeTransaction<Issue>[] = []
    source.subscribe(tx => txs.push(tx))
    // A cell edit of a grid can give a value of the wrong type.
    const result = await source.mutate([
      { type: 'update', id: 'a', changes: { rank: 'x' as unknown as number } },
      { type: 'add', row: { id: 'b', title: 2 as unknown as string, status: 'todo', rank: 1 } },
    ])
    expect(result.results).toEqual([
      { status: 'error', id: 'a', message: 'the row with the id a is not valid' },
      { status: 'error', id: 'b', message: 'the row with the id b is not valid' },
    ])
    expect(result.transaction).toEqual({ v: 1 })
    expect(map.entries()).toEqual([['a', { title: 'One', status: 'todo', rank: 0 }]])
    expect(txs).toEqual([])
    await expect(source.update('a', { rank: 'x' as unknown as number })).rejects.toThrow(
      /not valid/,
    )
  })

  it('merges an update into the value of the map at the time of the write', async () => {
    const { map, remote } = sharedMap()
    remote('a', { title: 'One', status: 'todo', rank: 0 })
    const source = mapSource(map, { rowOf: issueOf, valueOf: issueValue })
    const [row] = source.rows()
    remote('a', { title: 'One', status: 'doing', rank: 0 })
    await source.update(row!.id, { title: 'Renamed' })
    expect(map.get('a')).toEqual({ title: 'Renamed', status: 'doing', rank: 0 })
    // An update cannot change the id of the row.
    expect(await source.update('a', { id: 'b' })).toMatchObject({ id: 'a' })
    expect(map.get('b')).toBeUndefined()
    await expect(source.update('zz', { title: 'x' })).rejects.toThrow(/zz/)
  })

  it('gives the items of a timeline, and writes a new span back', async () => {
    type Bar = { id: string; start: number; end: number; label: string }
    const { map, remote } = sharedMap()
    remote('a', { start: 0, end: 3, label: 'Design' })
    const source = mapSource<Bar>(map, {
      rowOf: (id, value) => {
        if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
        const { start, end, label } = value
        if (typeof start !== 'number' || typeof end !== 'number' || typeof label !== 'string')
          return undefined
        return { id, start, end, label }
      },
      valueOf: ({ start, end, label }) => ({ start, end, label }),
    })
    expect(source.rows()).toEqual([{ id: 'a', start: 0, end: 3, label: 'Design' }])
    await source.update('a', { start: 2, end: 5 })
    expect(source.rows()).toEqual([{ id: 'a', start: 2, end: 5, label: 'Design' }])
  })
})

describe('a board move on a shared map', () => {
  const setup = () => {
    const { map, remote } = sharedMap()
    remote('a', { title: 'A', status: 'todo', rank: 0 })
    remote('b', { title: 'B', status: 'todo', rank: 1 })
    remote('c', { title: 'C', status: 'todo', rank: 2 })
    remote('d', { title: 'D', status: 'done', rank: 0 })
    const source = mapSource(map, { rowOf: issueOf, valueOf: issueValue, compare: byRank })
    const move = boardMove(source, { lane: 'status', rank: 'rank' })
    const lane = (status: string) =>
      source
        .rows()
        .filter(row => row.status === status)
        .map(row => row.id)
    const row = (id: string) => source.rows().find(issue => issue.id === id)!
    return { map, source, move, lane, row }
  }

  it('moves a card down in its lane: the card leaves its old place first', async () => {
    const { move, lane, row } = setup()
    await move(row('a'), 'todo', 1, 'todo')
    expect(lane('todo')).toEqual(['b', 'a', 'c'])
    await move(row('c'), 'todo', 0, 'todo')
    expect(lane('todo')).toEqual(['c', 'b', 'a'])
  })

  it('moves a card to another lane, at the top, the end and between two cards', async () => {
    const { move, lane, row } = setup()
    await move(row('a'), 'done', 1, 'todo')
    expect(lane('done')).toEqual(['d', 'a'])
    await move(row('b'), 'done', 0, 'todo')
    expect(lane('done')).toEqual(['b', 'd', 'a'])
    await move(row('c'), 'done', 2, 'todo')
    expect(lane('done')).toEqual(['b', 'd', 'c', 'a'])
    await move(row('d'), 'empty', 0, 'done')
    expect(lane('empty')).toEqual(['d'])
  })

  it('rejects when the write fails, so the board returns the card to its old place', async () => {
    const { map, move, row } = setup()
    const card = row('a')
    map.delete('a')
    await expect(move(card, 'done', 0, 'todo')).rejects.toThrow(/a/)
  })

  it('rejects a move to a lane that does not give a valid row', async () => {
    const { map, move, row } = setup()
    await expect(move(row('a'), 7, 0, 'todo')).rejects.toThrow(/not valid/)
    expect(map.get('a')).toEqual({ title: 'A', status: 'todo', rank: 0 })
  })
})
