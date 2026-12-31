// DocSession against the real server core on the in-page FakeHub, with the Yjs and Loro engines.
import { describe, expect, it } from 'vitest'
import { MemoryDocCache, MemoryDocStorage } from '@dovetail-ts/crdt'
import type { DocCache, DocEngine, DocStorage } from '@dovetail-ts/crdt'
import type { ClientMessage, ServerTransport } from '@dovetail-ts/protocol'
import { Connection, DocSession } from '../src/index.ts'
import { FakeClock, FakeHub, NetworkSwitch } from '../../test-support/src/index.ts'
import { createDovetailServer } from '../../server/src/server.ts'
import { yjsEngine } from '../../crdt-yjs/src/index.ts'
import { loroEngine } from '../../crdt-loro/src/index.ts'
import { settle } from './helpers.ts'

/** A real server core on a FakeHub, and a function that opens a client with a DocSession. */
function world(engine: DocEngine) {
  const clock = new FakeClock()
  const network = new NetworkSwitch()
  const hub = new FakeHub({ clock, network })
  const server = createDovetailServer({ clock })
  const peers: ServerTransport[] = []
  const sent: ClientMessage[] = []
  hub.onConnection(peer => {
    peers.push(peer)
    peer.onMessage(message => sent.push(message))
    server.accept(peer)
  })
  const client = async (
    storage: DocStorage = new MemoryDocStorage(),
    held = false,
    before?: (session: DocSession) => void,
    onError?: (error: unknown) => void,
    cache?: DocCache,
  ) => {
    const connection = new Connection({
      transport: () => hub.connect(),
      clock,
      network,
      random: () => 1,
      backoff: { base: 100, max: 1000 },
      ...(onError ? { onError } : {}),
    })
    if (held) {
      // Another part of the app (the store feed) already joined the room.
      connection.retain('note:1')
      connection.connect()
      await settle(clock)
    }
    const session = new DocSession({
      connection,
      room: 'note:1',
      doc: 'body',
      handle: engine.create(),
      storage,
      clock,
      ...(cache ? { cache } : {}),
    })
    before?.(session)
    await session.start()
    connection.connect()
    const map = session.handle.map('fields')
    return { connection, session, storage, map }
  }
  return { clock, network, hub, peers, sent, client, server }
}

describe.each([
  ['yjs', yjsEngine()],
  ['loro', loroEngine()],
])('DocSession with %s', (_name, engine: DocEngine) => {
  it('joins, syncs and relays the edits of two clients', async () => {
    const w = world(engine)
    const a = await w.client()
    const b = await w.client()
    await settle(w.clock)
    expect(a.session.synced).toBe(true)
    a.map.set('title', 'Plan')
    await settle(w.clock)
    expect(b.map.get('title')).toBe('Plan')
    b.map.set('body', 'Text')
    await settle(w.clock)
    expect(a.map.entries().sort()).toEqual([
      ['body', 'Text'],
      ['title', 'Plan'],
    ])
  })

  it('gives a late client the stored updates in the step 2 answers', async () => {
    const w = world(engine)
    const a = await w.client()
    await settle(w.clock)
    a.map.set('title', 'Plan')
    await settle(w.clock)
    const b = await w.client()
    await settle(w.clock)
    expect(b.map.get('title')).toBe('Plan')
  })

  it('keeps a local edit that comes before start(), and sends it', async () => {
    const w = world(engine)
    const storage = new MemoryDocStorage()
    const a = await w.client(storage, false, session => {
      session.handle.map('fields').set('title', 'Early')
    })
    await settle(w.clock)
    const b = await w.client()
    await settle(w.clock)
    expect(b.map.get('title')).toBe('Early')
    expect(a.session.synced).toBe(true)
  })

  it('stores a local edit that comes before start() until the server has it', async () => {
    const w = world(engine)
    w.network.set('offline')
    const storage = new MemoryDocStorage()
    await w.client(storage, false, session => {
      session.handle.map('fields').set('title', 'Early')
    })
    await settle(w.clock)
    expect(await storage.load('note:1', 'body')).toHaveLength(1)
  })

  it('does not join the room when destroy() comes during start()', async () => {
    const w = world(engine)
    const a = await w.client()
    await settle(w.clock)
    const session = new DocSession({
      connection: a.connection,
      room: 'note:2',
      doc: 'body',
      handle: engine.create(),
      storage: new MemoryDocStorage(),
      clock: w.clock,
    })
    const started = session.start()
    await session.destroy()
    await started
    await settle(w.clock)
    expect(a.connection.holders('note:2')).toBe(0)
    expect(a.connection.rooms).toEqual(['note:1'])
  })

  it('sends an edit whose storage fails while the room is joined again', async () => {
    const w = world(engine)
    const storage = new MemoryDocStorage()
    const a = await w.client(storage)
    await settle(w.clock)
    let fail = () => {}
    storage.append = () =>
      new Promise((_, reject) => (fail = () => reject(new Error('the disk is full'))))
    w.network.set('offline')
    await settle(w.clock)
    a.map.set('title', 'Offline')
    w.network.set('online')
    await settle(w.clock, 1000)
    expect(a.connection.isOpen).toBe(true)
    fail()
    await settle(w.clock)
    const b = await w.client()
    await settle(w.clock)
    expect(b.map.get('title')).toBe('Offline')
    expect(a.session.synced).toBe(true)
  })

  it('sends an offline edit that the storage could not keep', async () => {
    const w = world(engine)
    const storage = new MemoryDocStorage()
    const a = await w.client(storage)
    await settle(w.clock)
    w.network.set('offline')
    await settle(w.clock)
    storage.append = () => Promise.reject(new Error('the disk is full'))
    a.map.set('title', 'Offline')
    await settle(w.clock)
    w.network.set('online')
    await settle(w.clock, 1000)
    const b = await w.client()
    await settle(w.clock)
    expect(b.map.get('title')).toBe('Offline')
    expect(a.session.synced).toBe(true)
    // The server has the edit now, so a later join does not send it again.
    const updates = () => w.sent.filter(m => m.type === 'doc-update').length
    const before = updates()
    w.peers.find(peer => peer.isOpen)?.close(1011, 'restart')
    await settle(w.clock, 1000)
    expect(a.session.synced).toBe(true)
    expect(updates()).toBe(before)
  })

  it('skips the empty step 2 of a document that the server does not have', async () => {
    const w = world(engine)
    const errors: unknown[] = []
    const a = await w.client(new MemoryDocStorage(), false, undefined, error => errors.push(error))
    await settle(w.clock)
    expect(a.session.synced).toBe(true)
    expect(a.map.entries()).toEqual([])
    // An engine cannot read an empty update.
    expect(errors).toEqual([])
  })

  it('keeps the edits of both sides while offline, and converges when online', async () => {
    const w = world(engine)
    const a = await w.client()
    const b = await w.client()
    await settle(w.clock)
    w.network.set('offline')
    await settle(w.clock)
    a.map.set('a', 1)
    b.map.set('b', 2)
    await settle(w.clock)
    expect(await a.storage.load('note:1', 'body')).toHaveLength(1)
    expect(a.session.synced).toBe(false)
    w.network.set('online')
    await settle(w.clock, 1000)
    for (const side of [a, b]) {
      expect(side.map.entries().sort()).toEqual([
        ['a', 1],
        ['b', 2],
      ])
      expect(side.session.synced).toBe(true)
      expect(await side.storage.load('note:1', 'body')).toEqual([])
    }
  })

  it('sends the edits of a dropped client after it reconnects', async () => {
    const w = world(engine)
    const a = await w.client()
    const b = await w.client()
    await settle(w.clock)
    w.peers[0]!.close(1006, 'drop')
    a.map.set('a', 1)
    b.map.set('b', 2)
    await settle(w.clock, 1000)
    expect(a.map.get('b')).toBe(2)
    expect(b.map.get('a')).toBe(1)
  })

  it('loads the stored edits of an earlier page, and sends them', async () => {
    const w = world(engine)
    const storage = new MemoryDocStorage()
    const first = await w.client(storage)
    await settle(w.clock)
    w.network.set('offline')
    await settle(w.clock)
    first.map.set('draft', 'kept')
    await settle(w.clock)
    await first.session.destroy()
    w.network.set('online')
    const second = await w.client(storage)
    expect(second.map.get('draft')).toBe('kept')
    const other = await w.client()
    await settle(w.clock)
    expect(other.map.get('draft')).toBe('kept')
    expect(await storage.load('note:1', 'body')).toEqual([])
  })

  it('does not send the updates that it got from the server back to it', async () => {
    const w = world(engine)
    const a = await w.client()
    const b = await w.client()
    await settle(w.clock)
    a.map.set('title', 'Plan')
    await settle(w.clock)
    expect(w.sent.filter(m => m.type === 'doc-update')).toHaveLength(1)
    expect(b.map.get('title')).toBe('Plan')
  })

  it('connects the room awareness to the awareness of the document', async () => {
    const w = world(engine)
    const a = await w.client()
    const b = await w.client()
    await settle(w.clock)
    a.session.handle.awareness.setLocalStateField('user', { id: 'u1' })
    await settle(w.clock)
    const session = a.connection.session ?? ''
    expect(b.session.handle.awareness.getStates().get(session)).toEqual({ user: { id: 'u1' } })
    expect(a.session.handle.awareness.getStates().get(b.connection.session ?? '')).toEqual({})
    await a.session.destroy()
    await settle(w.clock)
    expect(b.session.handle.awareness.getStates().has(session)).toBe(false)
  })

  it('sends the null awareness state before it leaves the room', async () => {
    const w = world(engine)
    const a = await w.client()
    await settle(w.clock)
    a.session.handle.awareness.setLocalStateField('user', { id: 'u1' })
    await settle(w.clock)
    await a.session.destroy()
    await settle(w.clock)
    const tail = w.sent.filter(m => m.type === 'leave' || m.type === 'awareness').slice(-2)
    expect(tail.map(m => (m.type === 'awareness' ? `awareness ${m.state}` : m.type))).toEqual([
      'awareness null',
      'leave',
    ])
    expect(a.connection.error).toBeUndefined()
  })

  it('skips a doc update that the engine cannot apply, and stays live', async () => {
    const w = world(engine)
    const errors: unknown[] = []
    const a = await w.client(new MemoryDocStorage(), false, undefined, error => errors.push(error))
    const b = await w.client()
    await settle(w.clock)
    // The engine throws on these bytes ([255, 255, 255]).
    w.peers[0]!.send({ type: 'doc-update', room: 'note:1', doc: 'body', update: '////' })
    await settle(w.clock)
    expect(errors).toHaveLength(1)
    b.map.set('title', 'After')
    await settle(w.clock)
    expect(a.map.get('title')).toBe('After')
    expect(a.connection.state.value).toBe('open')
  })

  it('syncs on a room that another holder joined before', async () => {
    const w = world(engine)
    const a = await w.client(new MemoryDocStorage(), true)
    const b = await w.client()
    await settle(w.clock)
    expect(a.session.synced).toBe(true)
    a.map.set('title', 'Plan')
    await settle(w.clock)
    expect(b.map.get('title')).toBe('Plan')
  })

  it('removes its awareness state when it stops on a room that stays held', async () => {
    const w = world(engine)
    const a = await w.client(new MemoryDocStorage(), true)
    const b = await w.client()
    await settle(w.clock)
    const session = a.connection.session ?? ''
    expect(b.session.handle.awareness.getStates().has(session)).toBe(true)
    await a.session.destroy()
    await settle(w.clock)
    expect(b.session.handle.awareness.getStates().has(session)).toBe(false)
  })

  it('sends the local awareness state again before the server timeout', async () => {
    const w = world(engine)
    const a = await w.client()
    const b = await w.client()
    await settle(w.clock)
    a.session.handle.awareness.setLocalStateField('user', { id: 'u1' })
    await settle(w.clock)
    for (let i = 0; i < 4; i++) await settle(w.clock, 15_000)
    expect(b.session.handle.awareness.getStates().get(a.connection.session ?? '')).toEqual({
      user: { id: 'u1' },
    })
  })

  it('applies a server change in each client, and keeps it for a late client', async () => {
    const w = world(engine)
    const a = await w.client()
    await settle(w.clock)
    a.map.set('title', 'Plan')
    await settle(w.clock)
    let seen: unknown
    const changed = await w.server.changeDoc('note:1', 'body', engine, handle => {
      seen = handle.map('fields').get('title')
      handle.map('fields').set('status', 'done')
    })
    await settle(w.clock)
    expect(changed).toBe(true)
    expect(seen).toBe('Plan')
    expect(a.map.get('status')).toBe('done')
    const b = await w.client()
    await settle(w.clock)
    expect(b.map.entries().sort()).toEqual([
      ['status', 'done'],
      ['title', 'Plan'],
    ])
  })

  it('sends a server change with the server origin, and stores nothing for no change', async () => {
    const w = world(engine)
    const a = await w.client()
    await settle(w.clock)
    const origins: unknown[] = []
    a.connection.onMessage('doc-update', message => origins.push(message.origin))
    expect(await w.server.changeDoc('note:1', 'body', engine, () => {})).toBe(false)
    await w.server.changeDoc('note:1', 'body', engine, h => h.map('fields').set('a', 1))
    await settle(w.clock)
    expect(origins).toEqual(['server'])
  })

  it('shows the cached snapshot before the sync, offline', async () => {
    const w = world(engine)
    const earlier = engine.create()
    earlier.map('fields').set('title', 'Cached')
    const cache = new MemoryDocCache()
    await cache.save('note:1', 'body', earlier.snapshot())
    w.network.set('offline')
    const a = await w.client(new MemoryDocStorage(), false, undefined, undefined, cache)
    expect(a.map.get('title')).toBe('Cached')
    expect(a.session.synced).toBe(false)
  })

  it('saves a snapshot of the document when it is synced', async () => {
    const w = world(engine)
    const cache = new MemoryDocCache()
    const a = await w.client(new MemoryDocStorage(), false, undefined, undefined, cache)
    await settle(w.clock)
    a.map.set('title', 'Plan')
    await settle(w.clock)
    expect(a.session.synced).toBe(true)
    const snapshot = await cache.load('note:1', 'body')
    expect(engine.load(snapshot!).map('fields').get('title')).toBe('Plan')
  })

  it('does not replace the cache with an empty document when it stops before start()', async () => {
    const earlier = engine.create()
    earlier.map('fields').set('title', 'Cached')
    const cache = new MemoryDocCache()
    await cache.save('note:1', 'body', earlier.snapshot())
    const w = world(engine)
    const connection = new Connection({ transport: () => w.hub.connect(), clock: w.clock })
    const session = new DocSession({
      connection,
      room: 'note:1',
      doc: 'body',
      handle: engine.create(),
      storage: new MemoryDocStorage(),
      cache,
    })
    await session.destroy()
    const snapshot = await cache.load('note:1', 'body')
    expect(engine.load(snapshot!).map('fields').get('title')).toBe('Cached')
  })

  it('joins and syncs when the cache cannot load its snapshot', async () => {
    const w = world(engine)
    const cache: DocCache = {
      load: () => Promise.reject(new Error('The cache is not available.')),
      save: () => Promise.resolve(),
    }
    const a = await w.client(new MemoryDocStorage(), false, undefined, undefined, cache)
    await settle(w.clock)
    expect(a.session.synced).toBe(true)
  })

  it('skips a cached snapshot that the engine cannot load', async () => {
    const w = world(engine)
    const cache = new MemoryDocCache()
    await cache.save('note:1', 'body', new Uint8Array([255, 1, 2]))
    const a = await w.client(new MemoryDocStorage(), false, undefined, undefined, cache)
    await settle(w.clock)
    expect(a.session.synced).toBe(true)
  })
})
