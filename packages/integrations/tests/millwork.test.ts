import { afterEach, describe, expect, it, vi } from 'vitest'
import { Shape, Slot, field, money, onInvalid, uuid } from '@millwork-ts/core'
import type { InvalidReport } from '@millwork-ts/core'
import { OptimisticLedger } from '@dovetail-ts/core'
import type { JsonApiDocument, Resource, ResourceIdentifier } from '@dovetail-ts/protocol'
// The integrations package does not depend on the WarpDrive package, so the test imports its source.
import { storeSink } from '../../warp-drive/src/index.ts'
import type { FeedStore } from '../../warp-drive/src/index.ts'
import { millworkCodec, rollbackShapes } from '../src/millwork.ts'

class Address extends Shape {
  static override type = 'dovetail-test-address'
  @field accessor city!: string
  @field accessor zip!: string
}

/** A store that keeps the raw resources, as the cache of a WarpDrive store does. */
class RawStore implements FeedStore<string> {
  records = new Map<string, Resource>()

  push(document: { data: unknown; included?: unknown[] }): unknown {
    const data = document.data
    for (const r of [
      ...(Array.isArray(data) ? data : data ? [data] : []),
      ...(document.included ?? []),
    ] as Resource[]) {
      const before = this.records.get(`${r.type}:${r.id}`)
      this.records.set(`${r.type}:${r.id}`, {
        ...r,
        attributes: { ...before?.attributes, ...r.attributes },
      })
    }
    return null
  }

  peekRecord(type: string, id: string): unknown {
    return this.records.get(`${type}:${id}`) ?? null
  }

  unloadRecord(record: unknown): void {
    const { type, id } = record as Resource
    this.records.delete(`${type}:${id}`)
  }

  readonly cacheKeyManager = {
    peekResourceKey: (ref: ResourceIdentifier) =>
      this.records.has(`${ref.type}:${ref.id}`) ? `${ref.type}:${ref.id}` : undefined,
  }

  readonly cache = { peek: (key: string): unknown => this.records.get(key) }
}

const invoice = (total: unknown, extra: object = {}): JsonApiDocument => ({
  data: {
    type: 'invoice',
    id: '1',
    attributes: { title: 'March', total, ...extra } as Resource['attributes'] & object,
  },
})

const codec = millworkCodec({
  invoice: { total: [money, { wire: 'decimal' }], payer: uuid },
})

afterEach(() => onInvalid(undefined))

describe('millworkCodec', () => {
  it('writes each listed attribute in the wire form of its codec', () => {
    const out = codec(invoice({ amount: 19.9, currency: 'USD' }))
    expect(out).toEqual(invoice({ amount: '19.90', currency: 'USD' }))
  })

  it('makes a bad value null, and reports it to onInvalid', () => {
    const reports: InvalidReport[] = []
    onInvalid(report => void reports.push(report))
    const out = codec(invoice({ amount: 'x', currency: 'USD' }, { payer: 'not-a-uuid' }))
    expect(out).toEqual(invoice(null, { payer: null }))
    expect(reports.map(report => report.codec)).toEqual(['money', 'uuid'])
  })

  it('does not change other types, other attributes, or a missing attribute', () => {
    const note: JsonApiDocument = {
      data: [{ type: 'note', id: '1', attributes: { total: 'x' } }],
      included: [{ type: 'invoice', id: '2', attributes: { title: 'April' } }],
    }
    expect(codec(note)).toEqual(note)
  })

  it('changes the included resources too', () => {
    const out = codec({
      data: null,
      included: [
        { type: 'invoice', id: '2', attributes: { total: { amount: 5, currency: 'EUR' } } },
      ],
    })
    expect(out.included?.[0]?.attributes).toEqual({ total: { amount: '5.00', currency: 'EUR' } })
  })

  it('gives the same document when it runs on its own output', () => {
    const once = codec(invoice({ amount: 19.9, currency: 'USD' }))
    expect(codec(once)).toEqual(once)
  })

  it('keeps the store attributes through an optimistic write and a reject', () => {
    const store = new RawStore()
    const ledger = new OptimisticLedger(storeSink(store, { codec }))
    ledger.receive({ op: 'upsert', document: invoice({ amount: 10, currency: 'USD' }) })
    const base = structuredClone(store.records.get('invoice:1'))
    ledger.apply('w1', { op: 'upsert', document: invoice({ amount: 12.5, currency: 'USD' }) })
    expect(store.records.get('invoice:1')?.attributes?.['total']).toEqual({
      amount: '12.50',
      currency: 'USD',
    })
    ledger.reject('w1', 422, [{ title: 'Too much' }])
    expect(store.records.get('invoice:1')).toEqual(base)
  })
})

describe('rollbackShapes', () => {
  /**
   * A shape field of a record, as `@millwork-ts/warp-drive` binds it: the remote raw value is
   * the store state that the ledger puts there, and the local raw value is the edit of the user.
   */
  function shapeField(store: RawStore) {
    let local: unknown
    let edited = false
    const remote = () => store.records.get('order:1')?.attributes?.['shipTo']
    const slot = new Slot(
      { shape: Address },
      {
        read: () => (edited ? local : remote()),
        remote,
        write: next => {
          local = next
          edited = true
        },
      },
    )
    return () => slot.node() as Address
  }

  const address = { type: 'address', id: '9' }
  const order = (city: string): JsonApiDocument => ({
    data: { type: 'order', id: '1', attributes: { shipTo: { city, zip: '1' } } },
  })

  it('rolls back the shapes of a record that the server rejected', () => {
    const store = new RawStore()
    const ledger = new OptimisticLedger(storeSink(store))
    ledger.receive({ op: 'upsert', document: order('Toronto') })
    const shipTo = shapeField(store)
    const shapesOf = vi.fn((ref: ResourceIdentifier) =>
      ref.type === 'order' && ref.id === '1' ? [shipTo()] : [],
    )
    const stop = rollbackShapes(ledger, shapesOf)

    shipTo().city = 'Montreal'
    ledger.apply('w1', { op: 'upsert', document: order('Montreal') })
    expect(shipTo().isDirty).toBe(false)

    ledger.reject('w1', 422, [{ title: 'No' }])
    expect(shipTo().city).toBe('Toronto')
    expect(shipTo().isDirty).toBe(false)
    expect(shapesOf).toHaveBeenCalledTimes(1)

    // A dismiss changes the ledger, but it is not a new reject.
    ledger.dismiss('w1')
    expect(shapesOf).toHaveBeenCalledTimes(1)
    stop()
  })

  it('asks for the shapes of each record of the write: the data, the included ones, a delete', () => {
    const ledger = new OptimisticLedger(storeSink(new RawStore()))
    const asked: string[] = []
    const stop = rollbackShapes(ledger, ref => {
      asked.push(`${ref.type}:${ref.id}`)
      return []
    })
    const one = { type: 'order', id: '1' }
    const two = { type: 'order', id: '2' }
    ledger.apply('w1', { op: 'upsert', document: { data: [one, two], included: [address] } })
    ledger.reject('w1', 422, [])
    expect(asked.splice(0)).toEqual(['order:1', 'order:2', 'address:9'])
    ledger.apply('w2', { op: 'upsert', document: { data: null } })
    ledger.reject('w2', 422, [])
    expect(asked).toEqual([])
    ledger.apply('w3', { op: 'delete', ref: one })
    ledger.reject('w3', 422, [])
    expect(asked).toEqual(['order:1'])
    stop()
  })

  it('rolls back again when a retried write is rejected again', () => {
    const store = new RawStore()
    const ledger = new OptimisticLedger(storeSink(store))
    ledger.receive({ op: 'upsert', document: order('Toronto') })
    const shipTo = shapeField(store)
    const stop = rollbackShapes(ledger, () => [shipTo()])
    for (let i = 0; i < 2; i++) {
      // `SyncClient.retry(id)` dismisses the error and applies the write again with its id.
      ledger.dismiss('w1')
      shipTo().city = 'Montreal'
      ledger.apply('w1', { op: 'upsert', document: order('Montreal') })
      ledger.reject('w1', 422, [])
      expect(shipTo().city).toBe('Toronto')
    }
    stop()
  })

  it('without the binding, the edit stays after the reject', () => {
    const store = new RawStore()
    const ledger = new OptimisticLedger(storeSink(store))
    ledger.receive({ op: 'upsert', document: order('Toronto') })
    const shipTo = shapeField(store)
    shipTo().city = 'Montreal'
    ledger.apply('w1', { op: 'upsert', document: order('Montreal') })
    ledger.reject('w1', 422, [])
    expect(shipTo().city).toBe('Montreal')
    expect(shipTo().isDirty).toBe(true)
  })
})
