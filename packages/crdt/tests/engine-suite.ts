// The shared tests of a DocEngine. Each engine package runs them with a fixture that edits the
// text of its documents, because DocHandle has no content API.
import { afterEach, describe, expect, it } from 'vitest'
import {
  applySyncStep,
  CapabilityError,
  MemoryDocStorage,
  records,
  syncStep1,
} from '../src/index.ts'
import type { DocEngine, DocHandle, EngineCapabilities } from '../src/index.ts'
import { REPLAY, REPLAY_MAP, REPLAY_PEERS, REPLAY_START } from './merge-replay.ts'
import type { ReplayStep } from './merge-replay.ts'

export const REMOTE = 'remote'

/** An engine that makes documents of the type `H`. */
export interface EngineOf<H extends DocHandle> extends DocEngine {
  create(): H
  load(snapshot: Uint8Array): H
}

export interface EngineFixture<H extends DocHandle = DocHandle> {
  /** Makes the engine. `now` is the clock of the version dates. */
  engine(options: { now: () => number }): EngineOf<H>
  /** The capabilities that the engine must report. */
  capabilities: EngineCapabilities
  /** Inserts `text` at `index` in the `body` text, as a change with `origin`. */
  insert(handle: H, index: number, text: string, origin?: unknown): void
  /** Deletes `length` characters at `index` in the `body` text. */
  delete(handle: H, index: number, length: number): void
  /** The `body` text. */
  text(handle: H): string
}

/** Sends each local update of `a` to `b`, and back. Returns a function that stops it. */
export function pipe(a: DocHandle, b: DocHandle): () => void {
  const stopA = a.onUpdate((update, origin) => {
    if (origin !== REMOTE) b.applyUpdate(update, REMOTE)
  })
  const stopB = b.onUpdate((update, origin) => {
    if (origin !== REMOTE) a.applyUpdate(update, REMOTE)
  })
  return () => {
    stopA()
    stopB()
  }
}

/** The two steps of the protocol sync, in both directions. */
export function sync(a: DocHandle, b: DocHandle): void {
  for (const [from, to] of [
    [a, b],
    [b, a],
  ] as const) {
    const answer = applySyncStep(to, syncStep1(from))
    if (answer) applySyncStep(from, answer, REMOTE)
  }
}

/** Runs the shared tests for the engine of `fixture`. */
export function engineSuite<H extends DocHandle>(fixture: EngineFixture<H>): void {
  const open: DocHandle[] = []
  let now = 0
  const engine = () => fixture.engine({ now: () => now })
  const { insert, text } = fixture

  afterEach(() => {
    for (const handle of open.splice(0)) handle.destroy()
  })

  /** A new document with an empty `body` text. */
  function make(): H {
    const handle = engine().create()
    insert(handle, 0, '')
    open.push(handle)
    return handle
  }

  /** A second peer of `a`: it starts from the snapshot of `a`, so both share the root types. */
  function peer(a: H): H {
    const handle = engine().load(a.snapshot())
    open.push(handle)
    return handle
  }

  describe('the engine', () => {
    it('reports its capabilities', () => {
      expect(engine().capabilities).toEqual(fixture.capabilities)
    })

    it('loads a document from a snapshot', () => {
      const a = make()
      insert(a, 0, 'hello')
      const b = peer(a)
      expect(text(b)).toBe('hello')
      expect(b.engine.name).toBe(a.engine.name)
    })

    it('converges two documents through a pipe', () => {
      const a = make()
      const b = peer(a)
      pipe(a, b)
      insert(a, 0, 'abc')
      insert(b, 3, 'def')
      expect(text(a)).toBe('abcdef')
      expect(text(b)).toBe('abcdef')
    })

    it('converges with the doc-sync steps', () => {
      const a = make()
      const b = peer(a)
      insert(a, 0, 'left ')
      insert(b, 0, 'right')
      sync(a, b)
      expect(text(a)).toBe(text(b))
      expect(text(a)).toContain('left')
      expect(text(a)).toContain('right')
      // A second sync sends nothing new and changes nothing.
      sync(a, b)
      expect(text(a)).toBe(text(b))
    })

    it('merges offline edits later through DocStorage', async () => {
      const storage = new MemoryDocStorage()
      const a = make()
      const b = peer(a)
      const stop = pipe(a, b)
      insert(a, 0, 'shared ')
      stop()

      // A is offline: its local updates wait in the storage.
      const pending: Promise<void>[] = []
      a.onUpdate((update, origin) => {
        if (origin !== REMOTE) pending.push(storage.append('note:1', 'body', update))
      })
      insert(a, 7, 'offline')
      insert(b, 0, 'online ')
      await Promise.all(pending)

      // Online again: send the stored updates, sync, and clear the storage.
      for (const update of await storage.load('note:1', 'body')) b.applyUpdate(update, REMOTE)
      await storage.clear('note:1', 'body')
      sync(a, b)

      expect(text(a)).toBe(text(b))
      expect(text(a)).toContain('offline')
      expect(text(a)).toContain('online')
    })

    it('gives the origin of a merged update to onUpdate', () => {
      const a = make()
      const b = peer(a)
      const origins: unknown[] = []
      b.onUpdate((_update, origin) => origins.push(origin))
      insert(a, 0, 'x')
      b.applyUpdate(a.encodeUpdate(b.encodeStateVector()), REMOTE)
      expect(origins).toContain(REMOTE)
    })

    it('keeps shared maps in the document', () => {
      const a = make()
      const b = peer(a)
      pipe(a, b)
      const seen: [string[], unknown][] = []
      b.map('dovetail:threads').onChange((keys, origin) => seen.push([keys, origin]))
      a.map('dovetail:threads').set('t1', { body: 'Fix', resolved: false, tags: ['a', 1] })
      expect(b.map('dovetail:threads').get('t1')).toEqual({
        body: 'Fix',
        resolved: false,
        tags: ['a', 1],
      })
      expect(b.map('dovetail:threads').entries()).toEqual([
        ['t1', { body: 'Fix', resolved: false, tags: ['a', 1] }],
      ])
      expect(b.map('dovetail:comments').entries()).toEqual([])
      a.map('dovetail:threads').delete('t1')
      expect(b.map('dovetail:threads').get('t1')).toBeUndefined()
      expect(seen).toEqual([
        [['t1'], REMOTE],
        [['t1'], REMOTE],
      ])
    })

    it('keeps one whole value when two offline peers write one key', () => {
      const a = make()
      a.map('m').set('k', { id: 'k', rank: 'V', tags: ['x'] })
      const b = peer(a)
      a.map('m').set('k', { id: 'k', rank: 'a', tags: ['a'] })
      b.map('m').set('k', { id: 'k', rank: 'b', tags: ['b'] })
      sync(a, b)
      const value = a.map('m').get('k')
      expect(b.map('m').get('k')).toEqual(value)
      expect([
        { id: 'k', rank: 'a', tags: ['a'] },
        { id: 'k', rank: 'b', tags: ['b'] },
      ]).toContainEqual(value)
    })

    it('keeps the keys that two offline peers write to one map', () => {
      const a = make()
      const b = peer(a)
      a.map('dovetail:comments').set('t1/c1', 'From Ann')
      b.map('dovetail:comments').set('t1/c2', 'From Bob')
      sync(a, b)
      for (const handle of [a, b]) {
        expect(
          handle
            .map('dovetail:comments')
            .entries()
            .map(([key]) => key)
            .sort(),
        ).toEqual(['t1/c1', 't1/c2'])
      }
    })

    it('converges on the replay of a records run with concurrent writes to map keys', () => {
      const replay = (steps: readonly ReplayStep[], peers: H[]) => {
        for (const step of steps) {
          if (step[0] === 'set') peers[step[1]]!.map(REPLAY_MAP).set(step[2], step[3])
          else if (step[0] === 'delete') peers[step[1]]!.map(REPLAY_MAP).delete(step[2])
          else sync(peers[step[1]]!, peers[step[2]]!)
        }
      }
      const first = make()
      replay(REPLAY_START, [first])
      const peers = [first, ...Array.from({ length: REPLAY_PEERS - 1 }, () => peer(first))]
      replay(REPLAY, peers)
      for (const a of peers) for (const b of peers) if (a !== b) sync(a, b)
      const view = (handle: H) =>
        handle
          .map(REPLAY_MAP)
          .entries()
          .sort(([x], [y]) => (x < y ? -1 : 1))
      const expected = view(first)
      for (const handle of peers) expect(view(handle)).toEqual(expected)
    })
  })

  describe('shared lists', () => {
    if (!fixture.capabilities.sheet) {
      it('throw a CapabilityError for sheet', () => {
        expect(() => make().list('rows:s1')).toThrow(CapabilityError)
      })
      return
    }

    it('insert, read and delete values in order', () => {
      const rows = make().list('rows:s1')
      rows.insert(0, ['r1', 'r2', 'r3'])
      rows.insert(2, ['r9'])
      expect(rows.toArray()).toEqual(['r1', 'r2', 'r9', 'r3'])
      expect(rows.get(2)).toBe('r9')
      expect(rows.get(4)).toBeUndefined()
      rows.delete(1, 2)
      expect(rows.toArray()).toEqual(['r1', 'r3'])
    })

    it('keep JSON values', () => {
      const cols = make().list('cols:s1')
      cols.insert(0, [{ id: 'c1', width: 120 }, null, 3])
      expect(cols.toArray()).toEqual([{ id: 'c1', width: 120 }, null, 3])
    })

    it('give the delta and the origin to onChange, for local and merged changes', () => {
      const a = make()
      const b = peer(a)
      const seen: [unknown, unknown][] = []
      b.list('rows:s1').onChange((delta, origin) => seen.push([delta, origin]))
      b.list('rows:s1').insert(0, ['r1', 'r2'], 'me')
      a.applyUpdate(b.encodeUpdate(a.encodeStateVector()))
      a.list('rows:s1').delete(0, 1)
      sync(a, b)
      expect(seen).toEqual([
        [[{ insert: ['r1', 'r2'] }], 'me'],
        [[{ delete: 1 }], REMOTE],
      ])
    })

    it('stop the listener with the returned function', () => {
      const rows = make().list('rows:s1')
      let calls = 0
      const stop = rows.onChange(() => calls++)
      rows.insert(0, ['r1'])
      stop()
      rows.insert(0, ['r0'])
      expect(calls).toBe(1)
    })

    it('converge when two offline peers insert and delete at the same time', () => {
      const a = make()
      a.list('rows:s1').insert(0, ['r1', 'r2', 'r3'])
      const b = peer(a)
      a.list('rows:s1').delete(1, 1)
      b.list('rows:s1').insert(2, ['r4'])
      sync(a, b)
      expect(a.list('rows:s1').toArray()).toEqual(b.list('rows:s1').toArray())
      expect(a.list('rows:s1').toArray()).toEqual(['r1', 'r4', 'r3'])
    })

    it('converge through a pipe', () => {
      const a = make()
      const b = peer(a)
      pipe(a, b)
      a.list('rows:s1').insert(0, ['r1'])
      b.list('rows:s1').insert(1, ['r2'])
      expect(b.list('rows:s1').toArray()).toEqual(['r1', 'r2'])
      expect(a.list('rows:s1').toArray()).toEqual(['r1', 'r2'])
    })

    it('keep the list in a snapshot', () => {
      const a = make()
      a.list('rows:s1').insert(0, ['r1', 'r2'])
      expect(peer(a).list('rows:s1').toArray()).toEqual(['r1', 'r2'])
    })

    if (fixture.capabilities.undo) {
      it('undo the list changes of the local origin only', () => {
        const a = make()
        const b = peer(a)
        pipe(a, b)
        const mine = a.undoScope?.('me')
        if (!mine) throw new Error('No undo scope.')
        a.list('rows:s1').insert(0, ['mine'], 'me')
        b.list('rows:s1').insert(1, ['theirs'])
        expect(mine.undo()).toBe(true)
        expect(a.list('rows:s1').toArray()).toEqual(['theirs'])
        expect(b.list('rows:s1').toArray()).toEqual(['theirs'])
        expect(mine.redo()).toBe(true)
        expect(b.list('rows:s1').toArray()).toEqual(['mine', 'theirs'])
        mine.destroy()
      })
    }

    if (fixture.capabilities.history) {
      it('restore a list from a version', () => {
        const a = make()
        a.list('rows:s1').insert(0, ['r1', 'r2'])
        const v1 = a.versions?.create()
        if (!v1) throw new Error('No version.')
        a.list('rows:s1').delete(0, 2)
        a.versions?.restore(v1.id)
        expect(a.list('rows:s1').toArray()).toEqual(['r1', 'r2'])
      })
    }
  })

  describe('shared texts', () => {
    if (!fixture.capabilities.code) {
      it('throw a CapabilityError for code', () => {
        expect(() => make().text('code')).toThrow(CapabilityError)
      })
      return
    }

    it('insert, read and delete characters', () => {
      const code = make().text('code')
      code.insert(0, 'let x = 1')
      code.insert(4, 'y')
      expect(code.toString()).toBe('let yx = 1')
      code.delete(4, 1)
      expect(code.toString()).toBe('let x = 1')
    })

    it('merge the inserts of two offline peers (FR-4)', () => {
      const a = make()
      a.text('code').insert(0, 'let x = 1')
      const b = peer(a)
      a.text('code').insert(0, 'const ')
      b.text('code').insert(9, '0')
      sync(a, b)
      expect(a.text('code').toString()).toBe('const let x = 10')
      expect(b.text('code').toString()).toBe('const let x = 10')
    })

    it('give the delta and the origin to onChange, for local and merged changes', () => {
      const a = make()
      const b = peer(a)
      const seen: [unknown, unknown][] = []
      b.text('code').onChange((delta, origin) => seen.push([delta, origin]))
      b.text('code').insert(0, 'abc', 'me')
      a.applyUpdate(b.encodeUpdate(a.encodeStateVector()))
      a.text('code').delete(0, 1)
      sync(a, b)
      expect(seen).toEqual([
        [[{ insert: 'abc' }], 'me'],
        [[{ delete: 1 }], REMOTE],
      ])
    })

    it('stop the listener with the returned function', () => {
      const code = make().text('code')
      let calls = 0
      const stop = code.onChange(() => calls++)
      code.insert(0, 'a')
      stop()
      code.insert(0, 'b')
      expect(calls).toBe(1)
    })

    it('keep the text in a snapshot', () => {
      const a = make()
      a.text('code').insert(0, 'let x = 1')
      expect(peer(a).text('code').toString()).toBe('let x = 1')
    })

    if (fixture.capabilities.undo) {
      it('undo the text changes of the local origin only', () => {
        const a = make()
        const b = peer(a)
        pipe(a, b)
        const mine = a.undoScope?.('me')
        if (!mine) throw new Error('No undo scope.')
        a.text('code').insert(0, 'mine', 'me')
        b.text('code').insert(4, ' theirs')
        expect(mine.undo()).toBe(true)
        expect(a.text('code').toString()).toBe(' theirs')
        expect(b.text('code').toString()).toBe(' theirs')
        mine.destroy()
      })
    }

    if (fixture.capabilities.history) {
      it('restore a text from a version', () => {
        const a = make()
        a.text('code').insert(0, 'let x = 1')
        const v1 = a.versions?.create()
        if (!v1) throw new Error('No version.')
        a.text('code').delete(0, 4)
        a.versions?.restore(v1.id)
        expect(a.text('code').toString()).toBe('let x = 1')
      })
    }
  })

  describe('records', () => {
    /** A document with the records `names`, in that order under the root, and a peer of it. */
    function twoPeers(...names: string[]): [H, H] {
      const a = make()
      const list = records(a, 'records:test')
      for (const id of names) list.put({ id })
      return [a, peer(a)]
    }

    const ids = (handle: DocHandle, parent: string | null = null) =>
      records(handle, 'records:test')
        .children(parent)
        .map(record => record.id)

    it('put, move and remove records in order', () => {
      const list = records(make(), 'records:test')
      list.put({ id: 'a', title: 'A' })
      list.put({ id: 'b' })
      list.put({ id: 'c' }, { after: 'a' })
      expect(list.children(null).map(r => r.id)).toEqual(['a', 'c', 'b'])
      expect(list.get('a')).toMatchObject({ id: 'a', title: 'A', parent: null })
      list.move('b', { before: 'a' })
      expect(list.children(null).map(r => r.id)).toEqual(['b', 'a', 'c'])
      list.move('c', { parent: 'a' })
      expect(list.children(null).map(r => r.id)).toEqual(['b', 'a'])
      expect(list.children('a').map(r => r.id)).toEqual(['c'])
      list.patch('a', { title: 'A2' })
      expect(list.get('a')).toMatchObject({ title: 'A2', rank: list.get('a')?.rank })
      list.remove('b')
      expect(list.get('b')).toBeUndefined()
      expect(() => list.move('b', {})).toThrow(/no record/)
      expect(() => list.put({ id: 'a' })).toThrow(/exists/)
    })

    it('tell the listeners about changes, with the origin', () => {
      const list = records(make(), 'records:test')
      const seen: [string[], unknown][] = []
      const stop = list.onChange((changed, origin) => seen.push([changed, origin]))
      list.put({ id: 'a' }, {}, 'me')
      stop()
      list.put({ id: 'b' })
      expect(seen).toEqual([[['a'], 'me']])
    })

    it('ignore map values that are not records', () => {
      const handle = make()
      handle.map('records:test').set('x', 'not a record')
      handle.map('records:test').set('y', { id: 'z', rank: 'V', parent: null })
      expect(ids(handle)).toEqual([])
    })

    it('give one order when two peers move to the same place offline (FR-2)', () => {
      const [a, b] = twoPeers('x', 'y')
      records(a, 'records:test').put({ id: 'p' }, { after: 'x' })
      records(b, 'records:test').put({ id: 'q' }, { after: 'x' })
      sync(a, b)
      expect(ids(a)).toEqual(ids(b))
      expect(ids(a).slice(1, 3).sort()).toEqual(['p', 'q'])
    })

    it('show a record under the root when a peer deletes its parent (FR-3)', () => {
      const [a, b] = twoPeers('p', 'c')
      records(a, 'records:test').remove('p')
      records(b, 'records:test').move('c', { parent: 'p' })
      sync(a, b)
      expect(ids(a)).toEqual(['c'])
      expect(ids(b)).toEqual(['c'])
    })

    it('break a loop of two concurrent moves at the smallest id (FR-3)', () => {
      const [a, b] = twoPeers('a', 'b')
      records(a, 'records:test').move('a', { parent: 'b' })
      records(b, 'records:test').move('b', { parent: 'a' })
      sync(a, b)
      for (const handle of [a, b]) {
        expect(ids(handle)).toEqual(['a'])
        expect(ids(handle, 'a')).toEqual(['b'])
        expect(records(handle, 'records:test').parentOf('a')).toBeNull()
      }
    })

    it('converge after random moves, edits and deletes (NFR-1)', () => {
      for (let run = 0; run < 100; run++) {
        const random = seeded(run + 1)
        const [first] = twoPeers('n0', 'n1', 'n2')
        const peers = [first, ...Array.from({ length: 1 + (run % 4) }, () => peer(first))]
        for (let step = 0; step < 20; step++) {
          const handle = peers[Math.floor(random() * peers.length)]!
          const list = records(handle, 'records:test')
          const live = list.all().map(record => record.id)
          const pick = () => live[Math.floor(random() * live.length)]
          const action = random()
          if (action < 0.3 || live.length === 0)
            list.put({ id: `n${run}-${step}` }, { after: pick() })
          else if (action < 0.7) {
            const id = pick()!
            const target = pick()
            list.move(
              id,
              random() < 0.5 && target !== id
                ? { parent: target }
                : { before: target === id ? undefined : target },
            )
          } else if (action < 0.85) list.patch(pick()!, { step })
          else list.remove(pick()!)
          if (random() < 0.2) {
            const other = peers[Math.floor(random() * peers.length)]!
            if (other !== handle) sync(handle, other)
          }
        }
        for (const a of peers) for (const b of peers) if (a !== b) sync(a, b)
        const shape = (handle: DocHandle) => {
          const list = records(handle, 'records:test')
          const tree = (parent: string | null): unknown[] =>
            list.children(parent).map(record => [record.id, record.step, tree(record.id)])
          return tree(null)
        }
        const expected = shape(peers[0]!)
        const count = JSON.stringify(expected).match(/"n/g)?.length ?? 0
        expect(count).toBe(records(peers[0]!, 'records:test').all().length)
        for (const handle of peers) expect(shape(handle)).toEqual(expected)
      }
      // 100 runs with many merges. Automerge loads the document again after each merged update
      // (the reload of crdt-automerge), so on a busy machine the runs need more than 5 s.
    }, 30_000)
  })

  describe('awareness', () => {
    it('sends the local state and applies remote states', () => {
      const a = make()
      const b = make()
      const changes: unknown[] = []
      a.awareness.onChange(change => {
        changes.push(change)
        if (change.local) b.awareness.applyRemoteState('s-a', a.awareness.getLocalState())
      })
      a.awareness.setLocalStateField('user', { id: 'u1', name: 'Ann' })
      expect(changes).toEqual([
        { added: [], updated: [a.awareness.clientId], removed: [], local: true },
      ])
      expect(b.awareness.getStates().get('s-a')).toEqual({ user: { id: 'u1', name: 'Ann' } })

      const seen: unknown[] = []
      b.awareness.onChange(change => seen.push(change))
      b.awareness.applyRemoteState('s-a', { user: { id: 'u1', name: 'Ann' }, typing: true })
      b.awareness.applyRemoteState('s-a', null)
      b.awareness.applyRemoteState('s-a', null)
      expect(seen).toEqual([
        { added: [], updated: ['s-a'], removed: [], local: false },
        { added: [], updated: [], removed: ['s-a'], local: false },
      ])
      expect([...b.awareness.getStates().keys()]).toEqual([b.awareness.clientId])
    })

    it('removes the local client with a null state', () => {
      const a = make()
      const seen: unknown[] = []
      a.awareness.onChange(change => seen.push(change))
      a.awareness.setLocalState(null)
      expect(a.awareness.getLocalState()).toBeNull()
      expect(a.awareness.getStates().size).toBe(0)
      expect(seen).toEqual([
        { added: [], updated: [], removed: [a.awareness.clientId], local: true },
      ])
    })
  })

  describe('undo scopes', () => {
    if (!fixture.capabilities.undo) {
      it('are absent', () => {
        expect(make().undoScope).toBeUndefined()
      })
      return
    }

    it('undo the local changes, not the changes of peers', () => {
      const a = make()
      const b = peer(a)
      pipe(a, b)
      const mine = a.undoScope?.('me')
      if (!mine) throw new Error('No undo scope.')
      insert(a, 0, 'mine ', 'me')
      insert(b, 0, 'theirs ')
      expect(mine.canUndo).toBe(true)
      expect(mine.undo()).toBe(true)
      expect(text(a)).toBe('theirs ')
      expect(text(b)).toBe('theirs ')
      expect(mine.canRedo).toBe(true)
      expect(mine.redo()).toBe(true)
      expect(text(b)).toContain('mine')
      mine.destroy()
    })

    // The Tiptap features write the maps without an origin, after an edit of the user.
    it('do not undo a later write to a shared map', () => {
      const a = make()
      const mine = a.undoScope?.('me')
      if (!mine) throw new Error('No undo scope.')
      insert(a, 0, 'text', 'me')
      a.map('dovetail:threads').set('t1', { id: 't1' })
      expect(mine.undo()).toBe(true)
      expect(text(a)).toBe('')
      expect(a.map('dovetail:threads').get('t1')).toEqual({ id: 't1' })
      mine.destroy()
    })
  })

  describe('relative positions', () => {
    if (!fixture.capabilities.commentAnchors) {
      it('are absent', () => {
        expect(make().relativePosition).toBeUndefined()
      })
      return
    }

    it('follow edits before them', () => {
      const a = make()
      const b = peer(a)
      pipe(a, b)
      insert(a, 0, 'hello world')
      const position = a.relativePosition?.('body', 6)
      if (!position) throw new Error('No relative position.')
      insert(b, 0, '>> ')
      expect(a.absolutePosition?.(position)).toBe(9)
      expect(b.absolutePosition?.(position)).toBe(9)
    })
  })

  describe('versions', () => {
    if (!fixture.capabilities.history) {
      it('are absent', () => {
        const handle = make()
        expect(handle.versions).toBeUndefined()
        expect(() => {
          if (!handle.versions) throw new CapabilityError(handle.engine.name, 'history')
        }).toThrow(CapabilityError)
      })
      return
    }

    it('creates, lists, opens and restores versions that sync', () => {
      now = Date.parse('2026-12-03T10:00:00.000Z')
      const a = make()
      const b = peer(a)
      pipe(a, b)
      insert(a, 0, 'first draft')
      a.map('dovetail:threads').set('t1', { body: 'keep me' })
      const versionsA = a.versions
      const versionsB = b.versions
      if (!versionsA || !versionsB) throw new Error('No versions.')
      let changed = 0
      versionsB.onChange(() => changed++)

      const v1 = versionsA.create({ name: 'Draft', by: 'u1' })
      expect(v1).toEqual({
        id: v1.id,
        name: 'Draft',
        createdAt: '2026-12-03T10:00:00.000Z',
        by: 'u1',
      })
      expect(versionsB.list()).toEqual([v1])
      expect(changed).toBe(1)

      now += 1000
      fixture.delete(b, 0, 6)
      insert(b, 5, ' and more')
      a.map('dovetail:threads').set('t2', { body: 'new thread' })
      const v2 = versionsB.create()
      expect(v2.name).toBe('Version 2')
      expect(versionsA.list().map(v => v.id)).toEqual([v1.id, v2.id])

      const preview = versionsA.open(v1.id)
      expect(text(preview as H)).toBe('first draft')
      preview.destroy()
      expect(text(a)).toBe('draft and more')

      versionsB.restore(v1.id, 'restore')
      expect(text(a)).toBe('first draft')
      expect(text(b)).toBe('first draft')
      expect(a.map('dovetail:threads').get('t1')).toEqual({ body: 'keep me' })
      expect(a.map('dovetail:threads').get('t2')).toEqual({ body: 'new thread' })
      expect(versionsA.list()).toHaveLength(2)
    })

    it('throws a clear error for a version that does not exist', () => {
      expect(() => make().versions?.open('nope')).toThrow('No version "nope"')
    })
  })
}

/** A small random number generator with a seed, so that a failed run can run again. */
function seeded(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}
