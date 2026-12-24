import { describe, expect, it } from 'vitest'
import type { Resource, ResourceIdentifier, StoreOp } from '@dovetail-ts/protocol'
import { OptimisticLedger, remapOp } from '../src/index.ts'
import type { StoreSink } from '../src/index.ts'

/** A store in memory: each record by `type:id`. A push merges the fields, as `store.push` does. */
class MemorySink implements StoreSink {
  records = new Map<string, Resource>()
  log: string[] = []

  apply(op: StoreOp): void {
    if (op.op === 'delete') {
      this.records.delete(`${op.ref.type}:${op.ref.id}`)
      this.log.push(`delete ${op.ref.type}:${op.ref.id}`)
      return
    }
    const data = op.document.data
    for (const r of [
      ...(Array.isArray(data) ? data : data ? [data] : []),
      ...(op.document.included ?? []),
    ]) {
      const before = this.records.get(`${r.type}:${r.id}`)
      this.records.set(`${r.type}:${r.id}`, {
        ...r,
        attributes: { ...before?.attributes, ...r.attributes },
      })
      this.log.push(`upsert ${r.type}:${r.id}`)
    }
  }

  peek(ref: ResourceIdentifier): Resource | undefined {
    return this.records.get(`${ref.type}:${ref.id}`)
  }

  title(id: string): unknown {
    return this.records.get(`note:${id}`)?.attributes?.['title']
  }
}

const note = (
  id: string,
  attributes: Record<string, string>,
  relationships?: Resource['relationships'],
): StoreOp => ({
  op: 'upsert',
  document: { data: { type: 'note', id, attributes, ...(relationships ? { relationships } : {}) } },
})

function setup() {
  const sink = new MemorySink()
  const ledger = new OptimisticLedger(sink)
  return { sink, ledger }
}

describe('OptimisticLedger', () => {
  it('puts server ops in the store', () => {
    const { sink, ledger } = setup()
    ledger.receive(note('1', { title: 'A', body: 'x' }))
    expect(sink.title('1')).toBe('A')
    ledger.receive({ op: 'delete', ref: { type: 'note', id: '1' } })
    expect(sink.records.size).toBe(0)
  })

  it('applies a local change at once', () => {
    const { sink, ledger } = setup()
    ledger.receive(note('1', { title: 'A', body: 'x' }))
    ledger.apply('w1', note('1', { title: 'B' }))
    expect(sink.records.get('note:1')?.attributes).toEqual({ title: 'B', body: 'x' })
    expect(ledger.pending).toBe(1)
  })

  it('rebases pending changes on new server state from the feed', () => {
    const { sink, ledger } = setup()
    ledger.receive(note('1', { title: 'A', body: 'x' }))
    ledger.apply('w1', note('1', { title: 'B' }))
    ledger.receive(note('1', { title: 'A', body: 'y' }))
    expect(sink.records.get('note:1')?.attributes).toEqual({ title: 'B', body: 'y' })
  })

  it('on an ack with a document, makes it the base and rebases the other pending changes', () => {
    const { sink, ledger } = setup()
    ledger.receive(note('1', { title: 'A', body: 'x' }))
    ledger.apply('w1', note('1', { title: 'B' }))
    ledger.apply('w2', note('1', { body: 'z' }))
    ledger.ack('w1', { data: { type: 'note', id: '1', attributes: { title: 'B!', body: 'x' } } })
    expect(sink.records.get('note:1')?.attributes).toEqual({ title: 'B!', body: 'z' })
    expect(ledger.pending).toBe(1)
  })

  it('on an ack with no document, keeps the change as server state', () => {
    const { sink, ledger } = setup()
    ledger.receive(note('1', { title: 'A' }))
    ledger.apply('w1', note('1', { title: 'B' }))
    ledger.ack('w1')
    ledger.receive(note('1', { body: 'y' }))
    expect(sink.records.get('note:1')?.attributes).toEqual({ title: 'B', body: 'y' })
  })

  it('on a reject, rolls back to the server state and records the error', () => {
    const { sink, ledger } = setup()
    ledger.receive(note('1', { title: 'A' }))
    ledger.apply('w1', note('1', { title: '' }))
    ledger.reject('w1', 422, [{ title: 'Invalid' }])
    expect(sink.title('1')).toBe('A')
    expect(ledger.errors).toEqual([
      { id: 'w1', op: note('1', { title: '' }), status: 422, errors: [{ title: 'Invalid' }] },
    ])
  })

  it('keeps the later pending changes when an earlier one rolls back', () => {
    const { sink, ledger } = setup()
    ledger.receive(note('1', { title: 'A', body: 'x' }))
    ledger.apply('w1', note('1', { title: '' }))
    ledger.apply('w2', note('1', { body: 'z' }))
    ledger.reject('w1', 422, [])
    expect(sink.records.get('note:1')?.attributes).toEqual({ title: 'A', body: 'z' })
  })

  it('reads the base from the store when the ledger has not seen the record', () => {
    const { sink, ledger } = setup()
    sink.apply(note('1', { title: 'Loaded' }))
    ledger.apply('w1', note('1', { title: 'B' }))
    ledger.reject('w1', 422, [])
    expect(sink.title('1')).toBe('Loaded')
  })

  it('rolls back a create by removing the record', () => {
    const { sink, ledger } = setup()
    ledger.apply('w1', note('tmp-1', { title: 'New' }))
    expect(sink.title('tmp-1')).toBe('New')
    ledger.reject('w1', 422, [])
    expect(sink.records.has('note:tmp-1')).toBe(false)
  })

  it('rolls back a delete by putting the record back', () => {
    const { sink, ledger } = setup()
    ledger.receive(note('1', { title: 'A' }))
    ledger.apply('w1', { op: 'delete', ref: { type: 'note', id: '1' } })
    expect(sink.records.has('note:1')).toBe(false)
    ledger.reject('w1', 403, [])
    expect(sink.title('1')).toBe('A')
  })

  it('maps a temporary id to the server id on the ack, and remaps the pending changes', () => {
    const { sink, ledger } = setup()
    ledger.apply('w1', note('tmp-1', { title: 'New' }))
    ledger.apply('w2', note('tmp-1', { body: 'b' }))
    ledger.apply('w3', {
      op: 'upsert',
      document: {
        data: {
          type: 'comment',
          id: 'tmp-2',
          relationships: { note: { data: { type: 'note', id: 'tmp-1' } } },
        },
      },
    })
    ledger.ack('w1', { data: { type: 'note', id: '41', attributes: { title: 'New' } } })
    expect(sink.records.has('note:tmp-1')).toBe(false)
    expect(sink.records.get('note:41')?.attributes).toEqual({ title: 'New', body: 'b' })
    expect(ledger.resolveId('note', 'tmp-1')).toBe('41')
    expect(ledger.op('w3')).toEqual({
      op: 'upsert',
      document: {
        data: {
          type: 'comment',
          id: 'tmp-2',
          relationships: { note: { data: { type: 'note', id: '41' } } },
        },
      },
    })
  })

  it('takes the store state before the stored base, so a rollback keeps newer server data', () => {
    const { sink, ledger } = setup()
    ledger.receive(note('1', { title: 'Newer' }))
    ledger.apply('w1', note('1', { title: 'Local' }), {
      'note:1': { type: 'note', id: '1', attributes: { title: 'Old' } },
    })
    ledger.reject('w1', 422, [])
    expect(sink.title('1')).toBe('Newer')
  })

  it('takes the stored base when the store does not have the record', () => {
    const { sink, ledger } = setup()
    ledger.apply('w1', note('1', { title: 'Local' }), {
      'note:1': { type: 'note', id: '1', attributes: { title: 'Old' } },
    })
    ledger.reject('w1', 422, [])
    expect(sink.title('1')).toBe('Old')
  })

  it('keeps the change of a resource that the ack document does not have', () => {
    const { sink, ledger } = setup()
    ledger.receive(note('1', { title: 'A' }))
    ledger.receive(note('2', { title: 'B' }))
    ledger.apply('w1', {
      op: 'upsert',
      document: {
        data: { type: 'note', id: '1', attributes: { title: 'A2' } },
        included: [{ type: 'note', id: '2', attributes: { title: 'B2' } }],
      },
    })
    ledger.ack('w1', { data: { type: 'note', id: '1', attributes: { title: 'A2' } } })
    expect(sink.title('1')).toBe('A2')
    expect(sink.title('2')).toBe('B2')
  })

  it('maps the temporary id of the ack of another tab', () => {
    const { ledger } = setup()
    ledger.ack('w1', { data: { type: 'note', id: '41', attributes: {} } }, note('tmp-1', {}))
    expect(ledger.resolveId('note', 'tmp-1')).toBe('41')
  })

  it('calls the change listeners, and dismisses errors', () => {
    const { ledger } = setup()
    let changes = 0
    ledger.onChange(() => changes++)
    ledger.apply('w1', note('tmp-1', { title: 'New' }))
    ledger.reject('w1', 422, [])
    expect(changes).toBe(2)
    ledger.dismiss('w1')
    expect(ledger.errors).toEqual([])
    expect(changes).toBe(3)
  })

  it('ignores an ack or a reject of an unknown write', () => {
    const { sink, ledger } = setup()
    ledger.ack('nope')
    ledger.reject('nope', 422, [])
    expect(ledger.errors).toEqual([])
    expect(sink.log).toEqual([])
  })

  it('merges the ack document into the server state of the record', () => {
    const ops: StoreOp[] = []
    const ledger = new OptimisticLedger({
      apply: op => ops.push(op),
      peek: () => ({ type: 'note', id: '1', attributes: { title: 'Server', body: 'b' } }),
    })
    ledger.apply('w1', note('1', { title: 'Local' }))
    ledger.ack('w1', { data: { type: 'note', id: '1', attributes: { title: 'Acked' } } })
    expect(ops.at(-1)).toEqual(note('1', { title: 'Acked', body: 'b' }))
  })
})

describe('remapOp', () => {
  it('maps ids in data, relationships, included and delete refs', () => {
    const map = new Map([['note:tmp-1', '41']])
    expect(remapOp({ op: 'delete', ref: { type: 'note', id: 'tmp-1' } }, map)).toEqual({
      op: 'delete',
      ref: { type: 'note', id: '41' },
    })
    expect(
      remapOp(
        {
          op: 'upsert',
          document: {
            data: [
              {
                type: 'note',
                id: 'tmp-1',
                relationships: { tags: { data: [{ type: 'note', id: 'tmp-1' }] } },
              },
            ],
            included: [{ type: 'note', id: 'tmp-1' }],
          },
        },
        map,
      ),
    ).toEqual({
      op: 'upsert',
      document: {
        data: [
          {
            type: 'note',
            id: '41',
            relationships: { tags: { data: [{ type: 'note', id: '41' }] } },
          },
        ],
        included: [{ type: 'note', id: '41' }],
      },
    })
  })
})
