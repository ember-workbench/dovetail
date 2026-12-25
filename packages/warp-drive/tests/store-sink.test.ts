import { describe, expect, it } from 'vitest'
import type {
  JsonApiDocument,
  JsonObject,
  JsonValue,
  Resource,
  ResourceIdentifier,
} from '@dovetail-ts/protocol'
import type { JsonApiDocument as StoreDocument } from '@warp-drive/core/types/spec/json-api-raw'
import { OptimisticLedger } from '@dovetail-ts/core'
import type { Store } from '@warp-drive/core'
import { storeSink } from '../src/index.ts'
import type { FeedStore } from '../src/index.ts'
import type { StoreSink } from '@dovetail-ts/core'

/** The parts of a WarpDrive store that the sink uses, in memory. */
type StoreDocumentResource = Exclude<StoreDocument['included'], undefined>[number]

class FakeStore implements FeedStore {
  pushed: StoreDocument[] = []
  unloaded: object[] = []
  records = new Map<string, { record: object; resource: Resource | StoreDocumentResource }>()

  push(document: StoreDocument): unknown {
    this.pushed.push(document)
    const data = document.data
    for (const r of [
      ...(Array.isArray(data) ? data : data ? [data] : []),
      ...(document.included ?? []),
    ]) {
      const before = this.records.get(`${r.type}:${r.id}`)
      this.records.set(`${r.type}:${r.id}`, {
        record: before?.record ?? { type: r.type, id: r.id },
        resource: { ...r, attributes: { ...before?.resource.attributes, ...r.attributes } },
      })
    }
    return null
  }

  peekRecord(type: string, id: string | number): unknown {
    return this.records.get(`${type}:${id}`)?.record ?? null
  }

  unloadRecord(record: unknown): void {
    if (typeof record !== 'object' || record === null) return
    this.unloaded.push(record)
    for (const [key, entry] of this.records) if (entry.record === record) this.records.delete(key)
  }

  readonly cacheKeyManager = {
    peekResourceKey: (ref: ResourceIdentifier) =>
      this.records.has(`${ref.type}:${ref.id}`) ? { key: `${ref.type}:${ref.id}` } : undefined,
  }

  readonly cache = {
    peek: (key: { key: string }): unknown => this.records.get(key.key)?.resource,
  }
}

const doc = (id: string, title: string): JsonApiDocument => ({
  data: { type: 'note', id, attributes: { title } },
})

describe('storeSink', () => {
  it('pushes an upsert into the store', () => {
    const store = new FakeStore()
    storeSink(store).apply({ op: 'upsert', document: doc('1', 'A') })
    expect(store.pushed).toEqual([doc('1', 'A')])
  })

  it('unloads the record of a delete, and does nothing when the store does not have it', () => {
    const store = new FakeStore()
    const sink = storeSink(store)
    sink.apply({ op: 'upsert', document: doc('1', 'A') })
    sink.apply({ op: 'delete', ref: { type: 'note', id: '1' } })
    sink.apply({ op: 'delete', ref: { type: 'note', id: '2' } })
    expect(store.unloaded).toEqual([{ type: 'note', id: '1' }])
  })

  it('runs the codec on each document before the push', () => {
    const store = new FakeStore()
    const sink = storeSink(store, {
      codec: document => ({ ...document, meta: { decoded: true } }),
    })
    sink.apply({ op: 'upsert', document: doc('1', 'A') })
    expect(store.pushed).toEqual([{ ...doc('1', 'A'), meta: { decoded: true } }])
  })

  it('keeps the links that WarpDrive takes, and drops the others', () => {
    const store = new FakeStore()
    const push = (links: JsonObject | undefined) => {
      storeSink(store).apply({
        op: 'upsert',
        document: { data: { type: 'note', id: '1', ...(links ? { links } : {}) } },
      })
      return store.pushed.at(-1)?.data
    }
    const note = { type: 'note', id: '1' }
    expect(push(undefined)).toEqual(note)
    expect(push({ self: '/notes/1', related: '/notes' })).toEqual({
      ...note,
      links: { self: '/notes/1', related: '/notes' },
    })
    expect(push({ self: { href: '/notes/1' } })).toEqual({
      ...note,
      links: { self: { href: '/notes/1' } },
    })
    expect(push({ self: { href: '/notes/1', meta: { count: 1 }, title: 'x' } })).toEqual({
      ...note,
      links: { self: { href: '/notes/1', meta: { count: 1 } } },
    })
    for (const meta of ['x', null, [1]])
      expect(push({ self: { href: '/notes/1', meta } })).toEqual({
        ...note,
        links: { self: { href: '/notes/1' } },
      })
    const noLinks: JsonValue[] = [null, 1, ['/notes/1'], {}, { href: 1 }]
    for (const self of noLinks)
      expect(push({ self, related: '/notes' })).toEqual({ ...note, links: { related: '/notes' } })
    expect(push({ describedby: '/schema' })).toEqual({ ...note, links: {} })
  })

  it('pushes the relationships, the included resources and the meta of a document', () => {
    const store = new FakeStore()
    const author = { type: 'user', id: 'u1' }
    const document: JsonApiDocument = {
      data: [
        {
          type: 'note',
          id: '1',
          meta: { rev: 2 },
          relationships: {
            author: { data: author, links: { related: '/notes/1/author' }, meta: { a: 1 } },
            tags: { data: [{ type: 'tag', id: 't1' }] },
            parent: { data: null },
          },
        },
      ],
      included: [{ ...author, attributes: { name: 'Ada' } }],
      meta: { total: 1 },
    }
    storeSink(store).apply({ op: 'upsert', document })
    storeSink(store).apply({ op: 'upsert', document: { data: null } })
    expect(store.pushed).toEqual([document, { data: null }])
  })

  it('peeks the resource of a record from the cache', () => {
    const store = new FakeStore()
    const sink = storeSink(store)
    sink.apply({ op: 'upsert', document: doc('1', 'A') })
    expect(sink.peek?.({ type: 'note', id: '1' })).toEqual({
      type: 'note',
      id: '1',
      attributes: { title: 'A' },
    })
    expect(sink.peek?.({ type: 'note', id: '2' })).toBeUndefined()
  })

  it('works with the ledger: a reject of an edit puts back the loaded record', () => {
    const store = new FakeStore()
    storeSink(store).apply({ op: 'upsert', document: doc('1', 'Loaded') })
    const ledger = new OptimisticLedger(storeSink(store))
    ledger.apply('w1', { op: 'upsert', document: doc('1', 'Edit') })
    expect(store.records.get('note:1')?.resource.attributes).toEqual({ title: 'Edit' })
    ledger.reject('w1', 422, [])
    expect(store.records.get('note:1')?.resource.attributes).toEqual({ title: 'Loaded' })
  })
})

// A compile-time check: a real WarpDrive store is a FeedStore.
export function acceptsRealStore(store: Store): StoreSink {
  return storeSink(store)
}
