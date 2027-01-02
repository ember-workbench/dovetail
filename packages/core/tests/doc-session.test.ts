// DocSession against the real server core on the in-page FakeHub, with the Yjs and Loro engines.
import { describe, expect, it } from 'vitest'
import { MemoryDocCache, MemoryDocStorage } from '@dovetail-ts/crdt'
import type { DocCache, DocEngine, DocStorage } from '@dovetail-ts/crdt'
import type { ClientMessage, ServerTransport } from '@dovetail-ts/protocol'
import { Connection, DocSession } from '../src/index.ts'
import { FakeClock, FakeHub, NetworkSwitch } from '../../test-support/src/index.ts'
import { createDovetailServer } from '../../server/src/server.ts'
import type { DovetailServerOptions } from '../../server/src/server.ts'
import { MemoryDocPersistence } from '../../server/src/stores.ts'
import { yjsEngine } from '../../crdt-yjs/src/index.ts'
import { loroEngine } from '../../crdt-loro/src/index.ts'
import { settle } from './helpers.ts'

/** A real server core on a FakeHub, and a function that opens a client with a DocSession. */
function world(engine: DocEngine, options: DovetailServerOptions = {}) {
  const clock = new FakeClock()
  const network = new NetworkSwitch()
  const hub = new FakeHub({ clock, network })
  const server = createDovetailServer({ clock, ...options })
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

  describe('when the server refuses an update', () => {
    /** A server with a write right and a join right that the test can take away. */
    const guarded = (more: DovetailServerOptions = {}) => {
      const rights = { join: true, write: true }
      return {
        rights,
        ...world(engine, { authorize: (_u, _r, action) => rights[action], ...more }),
      }
    }

    it('keeps the update, is not synced, and tells the app once', async () => {
      const w = guarded()
      const a = await w.client()
      await settle(w.clock)
      const refusals: (string | undefined)[] = []
      a.session.onRefusalChange(refusal => refusals.push(refusal?.code))
      w.rights.write = false
      a.map.set('title', 'Refused')
      await settle(w.clock)
      a.map.set('body', 'Refused too')
      await settle(w.clock)
      expect(a.session.synced).toBe(false)
      expect(a.session.refusal?.code).toBe('forbidden')
      expect(refusals).toEqual(['forbidden'])
      expect(await a.storage.load('note:1', 'body')).toHaveLength(2)
    })

    it('sends the refused update again after the server accepts a later one', async () => {
      const w = guarded()
      const a = await w.client()
      const b = await w.client()
      await settle(w.clock)
      const refusals: (string | undefined)[] = []
      a.session.onRefusalChange(refusal => refusals.push(refusal?.code))
      w.rights.write = false
      a.map.set('title', 'Refused')
      await settle(w.clock)
      w.rights.write = true
      a.map.set('body', 'Accepted')
      await settle(w.clock)
      expect(b.map.entries().sort()).toEqual([
        ['body', 'Accepted'],
        ['title', 'Refused'],
      ])
      expect(a.session.synced).toBe(true)
      expect(refusals).toEqual(['forbidden', undefined])
      expect(await a.storage.load('note:1', 'body')).toEqual([])
    })

    it('sends the refused update again at the next join', async () => {
      const w = guarded()
      const a = await w.client()
      const b = await w.client()
      await settle(w.clock)
      w.rights.write = false
      a.map.set('title', 'Refused')
      await settle(w.clock)
      w.rights.write = true
      w.peers[0]!.close(1006, 'drop')
      await settle(w.clock, 1000)
      expect(b.map.get('title')).toBe('Refused')
      expect(a.session.synced).toBe(true)
      expect(a.session.refusal).toBeUndefined()
    })

    it('keeps the updates that it did not send, when a ping has no answer in time', async () => {
      let stall: Promise<boolean> | undefined
      let go = (_allowed: boolean) => {}
      const w = world(engine, {
        authorize: (_u, _r, action) => (action === 'write' && stall) || true,
      })
      const a = await w.client()
      const b = await w.client()
      await settle(w.clock)
      w.network.set('offline')
      await settle(w.clock)
      for (const key of ['a', 'b', 'c']) {
        a.map.set(key, 1)
        await settle(w.clock)
      }
      stall = new Promise(resolve => (go = resolve))
      w.network.set('online')
      await settle(w.clock, 1000)
      // The ack timeout is 15 s, and the heartbeat of 30 s does not close the connection yet.
      await settle(w.clock, 16_000)
      expect(a.session.synced).toBe(false)
      stall = undefined
      go(true)
      await settle(w.clock)
      a.map.set('d', 1)
      await settle(w.clock, 5000)
      expect(
        b.map
          .entries()
          .map(([key]) => key)
          .sort(),
      ).toEqual(['a', 'b', 'c', 'd'])
      expect(a.session.synced).toBe(true)
    })

    it('stops the round of an earlier join, so it does not clear the updates', async () => {
      const w = world(engine)
      const storage = new MemoryDocStorage()
      const a = await w.client(storage)
      await settle(w.clock)
      w.network.set('offline')
      await settle(w.clock)
      for (const key of ['a', 'b', 'c']) {
        a.map.set(key, 1)
        await settle(w.clock)
      }
      // Each pong waits for the test, so a second join can come during the first round.
      const pongs: (() => void)[] = []
      const ping = a.connection.ping.bind(a.connection)
      a.connection.ping = async () => {
        await ping()
        await new Promise<void>(resolve => pongs.push(resolve))
      }
      w.network.set('online')
      await settle(w.clock, 1000)
      const peer = [...w.peers].reverse().find(p => p.isOpen)!
      peer.send({ type: 'error', code: 'internal', room: 'note:1', message: 'Internal error.' })
      await settle(w.clock)
      pongs.shift()?.()
      await settle(w.clock, 1000)
      expect(w.sent.filter(m => m.type === 'join')).toHaveLength(3)
      pongs.shift()?.()
      await settle(w.clock)
      expect(a.session.synced).toBe(false)
      expect(await storage.load('note:1', 'body')).toHaveLength(3)
    })

    it('sends a long list of updates below the frame limit of the server', async () => {
      const w = world(engine)
      const a = await w.client()
      const b = await w.client()
      await settle(w.clock)
      w.network.set('offline')
      await settle(w.clock)
      for (let i = 0; i < 250; i++) a.map.set(`k${i}`, i)
      await settle(w.clock)
      w.network.set('online')
      const connections = w.peers.length
      for (let i = 0; i < 5; i++) await settle(w.clock, 1000)
      expect(b.map.entries()).toHaveLength(250)
      expect(a.session.synced).toBe(true)
      expect(w.peers).toHaveLength(connections + 2)
    })

    it('sends one stored update at a join, and no other when the server refuses it', async () => {
      const w = guarded()
      const a = await w.client()
      await settle(w.clock)
      w.rights.write = false
      for (let i = 0; i < 3; i++) {
        a.map.set('title', `Refused ${i}`)
        await settle(w.clock)
      }
      w.sent.length = 0
      w.peers[0]!.close(1006, 'drop')
      await settle(w.clock, 1000)
      expect(w.sent.filter(m => m.type === 'doc-update')).toHaveLength(1)
      expect(await a.storage.load('note:1', 'body')).toHaveLength(3)
    })

    it('drops an update that is not valid, and tells the app', async () => {
      const w = guarded({ validateUpdate: () => false })
      const cache = new MemoryDocCache()
      const a = await w.client(new MemoryDocStorage(), false, undefined, undefined, cache)
      await settle(w.clock)
      const before = await cache.load('note:1', 'body')
      a.map.set('title', 'Bad')
      await settle(w.clock)
      expect(a.session.refusal?.code).toBe('invalid-message')
      expect(a.session.synced).toBe(false)
      // A retry cannot help, so a reload of the page shows the document of the server.
      expect(await a.storage.load('note:1', 'body')).toEqual([])
      await a.session.destroy()
      expect(await cache.load('note:1', 'body')).toEqual(before)
    })

    it('is not synced again after an update that is not valid', async () => {
      let valid = true
      const w = world(engine, { validateUpdate: () => valid })
      const cache = new MemoryDocCache()
      const a = await w.client(new MemoryDocStorage(), false, undefined, undefined, cache)
      await settle(w.clock)
      const before = await cache.load('note:1', 'body')
      valid = false
      a.map.set('title', 'Bad')
      await settle(w.clock)
      valid = true
      a.map.set('body', 'Good')
      await settle(w.clock)
      w.peers[0]!.close(1006, 'drop')
      await settle(w.clock, 1000)
      // The document of the page has an update that the server never gets.
      expect(a.session.synced).toBe(false)
      expect(a.session.refusal?.code).toBe('invalid-message')
      expect(await a.storage.load('note:1', 'body')).toEqual([])
      expect(await cache.load('note:1', 'body')).toEqual(before)
    })

    it('asks for the document again when the server could not load it', async () => {
      const docs = new MemoryDocPersistence()
      const load = docs.load.bind(docs)
      let broken = false
      docs.load = (room, doc) => {
        if (broken) throw new Error('the database is down')
        return load(room, doc)
      }
      const w = world(engine, { docs })
      const b = await w.client()
      await settle(w.clock)
      b.map.set('title', 'Plan')
      await settle(w.clock)
      broken = true
      const a = await w.client()
      await settle(w.clock)
      expect(a.session.refusal?.code).toBe('internal')
      broken = false
      a.map.set('body', 'Text')
      await settle(w.clock)
      expect(a.map.get('title')).toBe('Plan')
      expect(a.session.synced).toBe(true)
    })

    it('keeps an update that the server did not check out of the cache', async () => {
      const w = world(engine, { validateUpdate: () => false })
      const cache = new MemoryDocCache()
      const storage = new MemoryDocStorage()
      const a = await w.client(storage, false, undefined, undefined, cache)
      await settle(w.clock)
      w.network.set('offline')
      await settle(w.clock)
      a.map.set('title', 'Bad')
      await settle(w.clock)
      await a.session.destroy()
      w.network.set('online')
      const b = await w.client(storage, false, undefined, undefined, cache)
      expect(b.map.get('title')).toBe('Bad')
      await settle(w.clock)
      expect(b.session.refusal?.code).toBe('invalid-message')
      await b.session.destroy()
      const c = await w.client(storage, false, undefined, undefined, cache)
      await settle(w.clock)
      expect(c.map.get('title')).toBeUndefined()
      expect(c.session.synced).toBe(true)
    })

    it('sends the updates of many documents below the frame limit of the server', async () => {
      const w = world(engine)
      const a = await w.client()
      await settle(w.clock)
      const sessions = await Promise.all(
        ['b', 'c'].map(async doc => {
          const session = new DocSession({
            connection: a.connection,
            room: 'note:1',
            doc,
            handle: engine.create(),
            storage: new MemoryDocStorage(),
            clock: w.clock,
          })
          await session.start()
          return session
        }),
      )
      await settle(w.clock)
      w.network.set('offline')
      await settle(w.clock)
      const all = [a.session, ...sessions]
      for (const session of all)
        for (let i = 0; i < 120; i++) session.handle.map('fields').set(`k${i}`, i)
      await settle(w.clock)
      const connections = w.peers.length
      w.network.set('online')
      for (let i = 0; i < 8; i++) await settle(w.clock, 1000)
      expect(all.map(session => session.synced)).toEqual([true, true, true])
      expect(w.peers).toHaveLength(connections + 1)
    })

    it('does not go over the frame limit while the server refuses one update', async () => {
      // An `internal` error for the second update only, at each send of it.
      let count = 0
      let second = ''
      const docs = new MemoryDocPersistence()
      const w = world(engine, {
        docs: {
          load: (room, doc) => docs.load(room, doc),
          append: (room, doc, update) => {
            if (++count === 2) second = update
            if (update === second) throw new Error('the row is locked')
            return docs.append(room, doc, update)
          },
        },
      })
      const a = await w.client()
      await settle(w.clock)
      for (let i = 0; i < 100; i++) {
        a.map.set(`k${i}`, i)
        await settle(w.clock, 200)
      }
      expect(a.session.synced).toBe(false)
      expect(w.peers).toHaveLength(1)
      expect(w.sent.filter(m => m.type === 'doc-update').length).toBeLessThan(2500)
    })

    it('sends the waiting updates with no new edit, when the server answers again', async () => {
      let stall: Promise<boolean> | undefined
      let go = (_allowed: boolean) => {}
      const w = world(engine, {
        authorize: (_u, _r, action) => (action === 'write' && stall) || true,
      })
      const a = await w.client()
      const b = await w.client()
      await settle(w.clock)
      w.network.set('offline')
      await settle(w.clock)
      for (const key of ['a', 'b', 'c']) a.map.set(key, 1)
      await settle(w.clock)
      stall = new Promise(resolve => (go = resolve))
      w.network.set('online')
      await settle(w.clock, 1000)
      await settle(w.clock, 16_000)
      stall = undefined
      go(true)
      await settle(w.clock, 5000)
      expect(b.map.entries()).toHaveLength(3)
      expect(a.session.synced).toBe(true)
    })

    it.each([
      ['the storage has the updates', false],
      ['the storage does not work', true],
    ])('sends each update one time to a slow server, when %s', async (_case, broken) => {
      const clocks: FakeClock[] = []
      const docs = new MemoryDocPersistence()
      let appends = 0
      const w = world(engine, {
        docs: {
          load: (room, doc) => docs.load(room, doc),
          append: async (room, doc, update) => {
            appends++
            await new Promise<void>(resolve => clocks[0]!.setTimeout(resolve, 100))
            return docs.append(room, doc, update)
          },
        },
      })
      clocks.push(w.clock)
      const storage = new MemoryDocStorage()
      const load = storage.load.bind(storage)
      const a = await w.client(storage)
      await settle(w.clock)
      w.network.set('offline')
      await settle(w.clock)
      const fail = () => Promise.reject(new Error('the database is closed'))
      if (broken) storage.append = storage.load = fail
      for (let i = 0; i < 180; i++) a.map.set(`k${i}`, i)
      await settle(w.clock)
      w.network.set('online')
      await settle(w.clock, 1000)
      for (let i = 0; i < 400; i++) {
        w.clock.tick(100)
        for (let j = 0; j < 3; j++) await new Promise<void>(resolve => setImmediate(resolve))
      }
      storage.load = load
      await settle(w.clock, 5000)
      expect(appends).toBe(180)
      expect(a.session.synced).toBe(true)
    })

    it('sends the edits that the storage could not keep, when it cannot load', async () => {
      const w = world(engine)
      const storage = new MemoryDocStorage()
      const load = storage.load.bind(storage)
      const a = await w.client(storage)
      const b = await w.client()
      await settle(w.clock)
      w.network.set('offline')
      await settle(w.clock)
      const broken = () => Promise.reject(new Error('the database is closed'))
      storage.append = broken
      storage.load = broken
      a.map.set('a', 1)
      a.map.set('b', 2)
      await settle(w.clock)
      w.sent.length = 0
      w.network.set('online')
      await settle(w.clock, 1000)
      for (let i = 0; i < 6; i++) await settle(w.clock, 5000)
      expect(b.map.entries()).toHaveLength(2)
      expect(w.sent.filter(m => m.type === 'doc-update')).toHaveLength(2)
      // The storage can have an edit of an earlier page, which the server does not have.
      expect(a.session.synced).toBe(false)
      storage.load = load
      await settle(w.clock, 5000)
      expect(a.session.synced).toBe(true)
    })

    it('keeps an edit of a listener out of the cache until the server has it', async () => {
      let valid = true
      const w = world(engine, { validateUpdate: () => valid })
      const cache = new MemoryDocCache()
      const storage = new MemoryDocStorage()
      const edit = (session: DocSession) =>
        session.onSyncChange(synced => {
          if (!synced || !valid) return
          valid = false
          session.handle.map('fields').set('title', 'Bad')
        })
      const a = await w.client(storage, false, edit, undefined, cache)
      await settle(w.clock)
      expect(a.session.refusal?.code).toBe('invalid-message')
      await a.session.destroy()
      const b = await w.client(storage, false, undefined, undefined, cache)
      await settle(w.clock)
      expect(b.map.get('title')).toBeUndefined()
      expect(b.session.synced).toBe(true)
    })

    it('is not synced when a listener of the refusal makes an edit', async () => {
      const w = guarded()
      const a = await w.client()
      await settle(w.clock)
      w.rights.write = false
      a.map.set('title', 'Refused')
      await settle(w.clock)
      const atSync: number[] = []
      a.session.onRefusalChange(refusal => {
        if (!refusal) a.map.set('body', 'Listener')
      })
      a.session.onSyncChange(synced => {
        if (synced) atSync.push(w.sent.filter(m => m.type === 'ping').length)
      })
      w.rights.write = true
      w.sent.length = 0
      a.map.set('note', 'Accepted')
      await settle(w.clock)
      // The second ping confirms the edit of the listener.
      expect(atSync).toEqual([w.sent.filter(m => m.type === 'ping').length])
      expect(a.session.synced).toBe(true)
    })

    it('ignores the refusal of another document of the room', async () => {
      const w = guarded()
      const a = await w.client()
      await settle(w.clock)
      const error = { type: 'error', code: 'forbidden', message: 'No.' } as const
      w.peers[0]!.send({ ...error, room: 'note:1', doc: 'other' })
      w.peers[0]!.send({ ...error, room: 'note:2', doc: 'body' })
      w.peers[0]!.send(error)
      a.map.set('title', 'Plan')
      await settle(w.clock)
      expect(a.session.refusal).toBeUndefined()
      expect(a.session.synced).toBe(true)
    })

    it('stops when the server removes it from the room, and starts again at the next join', async () => {
      const w = guarded()
      const a = await w.client()
      const b = await w.client()
      await settle(w.clock)
      b.session.handle.awareness.setLocalStateField('user', { id: 'u2' })
      await settle(w.clock)
      const peer = b.connection.session ?? ''
      expect(a.session.handle.awareness.getStates().has(peer)).toBe(true)
      w.rights.join = false
      await w.server.reauthorize({ room: 'note:1' })
      await settle(w.clock)
      expect(a.session.synced).toBe(false)
      expect(a.session.refusal?.code).toBe('forbidden')
      expect(a.session.handle.awareness.getStates().has(peer)).toBe(false)
      w.sent.length = 0
      a.map.set('title', 'Offline')
      a.session.handle.awareness.setLocalStateField('user', { id: 'u1' })
      await settle(w.clock, 15_000)
      expect(w.sent.filter(m => m.type !== 'ping')).toEqual([])
      w.rights.join = true
      await Promise.all([a.connection.join('note:1'), b.connection.join('note:1'), settle(w.clock)])
      await settle(w.clock)
      expect(b.map.get('title')).toBe('Offline')
      expect(a.session.synced).toBe(true)
      expect(a.session.refusal).toBeUndefined()
    })

    it('tells the app that the server refused the join', async () => {
      const w = guarded()
      w.rights.join = false
      const a = await w.client()
      await settle(w.clock)
      expect(a.session.refusal?.code).toBe('forbidden')
      const late = await w.client(new MemoryDocStorage(), true)
      await settle(w.clock)
      expect(late.session.refusal?.code).toBe('forbidden')
    })
  })
})
