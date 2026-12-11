import { describe, expect, it } from 'vitest'
import type { AuditChange, AuditResource, JsonApiDocument } from '@dovetail-ts/protocol'
import { FakeClock } from '../../test-support/src/index.ts'
import {
  AuditConflict,
  MemoryAuditStore,
  REDACTED,
  auditHash,
  auditTrail,
  createDovetailServer,
  verifyAuditChain,
} from '../src/index.ts'
import type { AuditTrailOptions, OtelApi, SnapshotProvider } from '../src/index.ts'

const START = Date.parse('2026-12-11T09:00:00.000Z')
const note = { type: 'note', id: '1' }
const ana = { type: 'user', id: 'u1' }

/** A server that keeps each publish. */
function setup(options: AuditTrailOptions = {}) {
  const clock = new FakeClock(START)
  const feed: { room: string; event: AuditResource }[] = []
  const providers: SnapshotProvider[] = []
  let next = 0
  const server = {
    publish(room: string, document: JsonApiDocument) {
      feed.push({ room, event: structuredClone(document.data as AuditResource) })
      return 'c1'
    },
    snapshot(provider: SnapshotProvider) {
      providers.push(provider)
      return () => void providers.splice(providers.indexOf(provider), 1)
    },
  }
  const audit = auditTrail(server, { clock, id: () => `e${++next}`, ...options })
  const snapshot = async (room: string) =>
    (await Promise.all(providers.map(p => p(room, null))))
      .flatMap(d => d ?? [])
      .flatMap(d => d.data as AuditResource[])
  return { clock, feed, audit, snapshot, providers }
}

describe('auditTrail', () => {
  it('records an event and sends it to the audit room of the record', async () => {
    const { audit, feed } = setup()
    const event = await audit.record({
      action: 'updated',
      actor: ana,
      target: note,
      changes: { title: ['Plan', 'Plan B'] },
      summary: 'Ana changed the title',
      metadata: { ip: '10.0.0.1' },
    })
    expect(event).toEqual({
      type: 'audit-event',
      id: 'e1',
      attributes: {
        action: 'updated',
        at: '2026-12-11T09:00:00.000Z',
        changes: { title: ['Plan', 'Plan B'] },
        summary: 'Ana changed the title',
        metadata: { ip: '10.0.0.1' },
        seq: 1,
        previousHash: null,
        hash: await auditHash(event),
        traceparent: null,
      },
      relationships: { actor: { data: ana }, target: { data: note } },
    })
    expect(event.attributes.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(feed).toEqual([{ room: 'audit:note:1', event }])
  })

  it('records an action of the system with no changes, to the rooms of the app', async () => {
    const { audit, feed } = setup()
    const event = await audit.record({ action: 'archived', target: note, rooms: ['team:7', 'ops'] })
    expect(event.relationships.actor.data).toBeNull()
    expect(event.attributes.changes).toBeNull()
    expect(event.attributes.metadata).toEqual({})
    expect(feed.map(entry => entry.room)).toEqual(['team:7', 'ops'])
    await audit.record({ action: 'restored', target: note, rooms: 'ops' })
    expect(feed.at(-1)?.room).toBe('ops')
  })

  it('makes a chain for each record, also for events that start at the same time', async () => {
    const { audit } = setup()
    const other = { type: 'note', id: '2' }
    const events = await Promise.all([
      audit.record({ action: 'created', target: note }),
      audit.record({ action: 'updated', target: note }),
      audit.record({ action: 'created', target: other }),
      audit.record({ action: 'deleted', target: note }),
    ])
    const [first, second, alone, third] = events.map(event => event.attributes)
    expect([first!.seq, second!.seq, third!.seq, alone!.seq]).toEqual([1, 2, 3, 1])
    expect(second!.previousHash).toBe(first!.hash)
    expect(third!.previousHash).toBe(second!.hash)
    expect(alone!.previousHash).toBeNull()
    expect(await audit.verify(note)).toEqual({ ok: true, count: 3 })
    expect(await audit.verify({ type: 'note', id: 'none' })).toEqual({ ok: true, count: 0 })
  })

  it('goes on after an error of the store', async () => {
    const store = new MemoryAuditStore()
    const append = store.append.bind(store)
    let fail = true
    store.append = (event, rooms) => {
      if (fail) throw new Error('no disk')
      append(event, rooms)
    }
    const { audit, feed } = setup({ store })
    await expect(audit.record({ action: 'created', target: note })).rejects.toThrow('no disk')
    expect(feed).toEqual([])
    fail = false
    expect((await audit.record({ action: 'created', target: note })).attributes.seq).toBe(1)
  })

  it('makes the event again when another process took its place in the chain', async () => {
    const store = new MemoryAuditStore()
    const append = store.append.bind(store)
    let taken = 2
    store.append = async (event, rooms) => {
      if (taken > 0) {
        const other = structuredClone(event)
        other.id = `other${taken--}`
        other.attributes.hash = await auditHash(other)
        append(other, rooms)
        throw new AuditConflict()
      }
      append(event, rooms)
    }
    const { audit, feed } = setup({ store })
    const event = await audit.record({ action: 'created', target: note })
    expect(event.attributes.seq).toBe(3)
    expect(event.id).toBe('e1')
    expect(feed).toHaveLength(1)
    expect(await audit.verify(note)).toEqual({ ok: true, count: 3 })
    store.append = () => {
      throw new AuditConflict()
    }
    await expect(audit.record({ action: 'updated', target: note })).rejects.toThrow(AuditConflict)
  })

  it('makes the same hash as the Ruby and Python servers', async () => {
    const event: AuditResource = {
      type: 'audit-event',
      id: 'e1',
      attributes: {
        action: 'updated',
        at: '2026-12-11T09:00:00.000Z',
        changes: { title: ['Plan', 'Plan "B" é\n/'], count: [1, 2.5], done: [false, null] },
        summary: 'Ana changed the title',
        metadata: { ip: '10.0.0.1', tags: ['a', { z: 1, a: 2 }] },
        seq: 2,
        previousHash: 'abc',
        hash: '',
        traceparent: '00-x-01',
      },
      relationships: { actor: { data: ana }, target: { data: note } },
    }
    expect(await auditHash(event)).toBe(
      '807ebcaf2c71480e3b55293078ab17468b5a39c6a0113bc8b5d64aef707bdda3',
    )
  })

  it('keeps the values of secret fields out of an event', async () => {
    const { audit } = setup()
    const event = await audit.record({
      action: 'updated',
      target: { type: 'user', id: 'u1' },
      changes: { name: ['Ana', 'Ana L'], password_digest: ['a', 'b'], apiToken: [null, 't'] },
    })
    expect(event.attributes.changes).toEqual({
      name: ['Ana', 'Ana L'],
      password_digest: [REDACTED, REDACTED],
      apiToken: [REDACTED, REDACTED],
    })
    expect(JSON.stringify(event)).not.toContain('"t"')
  })

  it('takes the names of the secret fields, or a function', async () => {
    const changes: Record<string, AuditChange> = { ssn: ['1', '2'], password: ['a', 'b'] }
    const named = setup({ redact: ['ssn'] })
    const one = await named.audit.record({
      action: 'updated',
      target: note,
      changes: { ...changes },
    })
    expect(one.attributes.changes).toEqual({ ssn: [REDACTED, REDACTED], password: ['a', 'b'] })
    const none = setup({ redact: () => false })
    const two = await none.audit.record({
      action: 'updated',
      target: note,
      changes: { ...changes },
    })
    expect(two.attributes.changes).toEqual(changes)
  })

  it('gives the newest events of a room to a member that joins, the oldest first', async () => {
    const { audit, snapshot } = setup({ snapshot: 2 })
    for (const action of ['created', 'updated', 'archived'])
      await audit.record({ action, target: note })
    expect((await snapshot('audit:note:1')).map(event => event.attributes.action)).toEqual([
      'updated',
      'archived',
    ])
    expect(await snapshot('audit:note:2')).toEqual([])
  })

  it('sends no snapshot when the app turns it off, and stops', async () => {
    const off = setup({ snapshot: 0 })
    await off.audit.record({ action: 'created', target: note })
    expect(await off.snapshot('audit:note:1')).toEqual([])
    const { audit, providers } = setup()
    audit.stop()
    expect(providers).toEqual([])
  })

  it('lists the events of a room in pages, the newest first', async () => {
    const { audit } = setup()
    for (const action of ['a', 'b', 'c', 'd', 'e']) await audit.record({ action, target: note })
    const actions = async (page?: { before?: string; limit?: number }) =>
      (await audit.list('audit:note:1', page)).map(event => event.attributes.action)
    expect(await actions({ limit: 2 })).toEqual(['e', 'd'])
    expect(await actions({ limit: 2, before: 'e4' })).toEqual(['c', 'b'])
    expect(await actions({ before: 'e1' })).toEqual([])
    expect(await actions()).toEqual(['e', 'd', 'c', 'b', 'a'])
    expect(await actions({ before: 'none' })).toEqual([])
  })

  it('keeps the trace of the code that did the action', async () => {
    const otel: Pick<OtelApi, 'context' | 'propagation'> = {
      context: { active: () => 'ctx' },
      propagation: {
        inject: (context, carrier) => {
          carrier['traceparent'] = `00-${String(context)}-01`
        },
        extract: () => null,
      },
    }
    const { audit } = setup({ otel })
    const event = await audit.record({ action: 'created', target: note })
    expect(event.attributes.traceparent).toBe('00-ctx-01')
    const given = await audit.record({ action: 'updated', target: note, traceparent: '00-x-01' })
    expect(given.attributes.traceparent).toBe('00-x-01')
    expect(await audit.verify(note)).toEqual({ ok: true, count: 2 })
  })

  it('sends the events through a real server to a member that joins later', async () => {
    const server = createDovetailServer()
    const audit = auditTrail(server)
    await audit.record({ action: 'created', target: note })
    expect(await audit.list('audit:note:1')).toHaveLength(1)
    server.close()
  })
})

describe('verifyAuditChain', () => {
  async function chain() {
    const store = new MemoryAuditStore()
    const { audit } = setup({ store })
    for (const action of ['created', 'updated', 'archived'])
      await audit.record({ action, target: note })
    return store.chain(note)
  }

  it('finds a changed event', async () => {
    const events = await chain()
    events[1]!.attributes.changes = { title: ['a', 'b'] }
    expect(await verifyAuditChain(events)).toEqual({
      ok: false,
      count: 3,
      seq: 2,
      id: 'e2',
      reason: 'hash',
    })
  })

  it('finds a removed event', async () => {
    const [first, , third] = await chain()
    expect(await verifyAuditChain([first!, third!])).toMatchObject({ ok: false, reason: 'order' })
  })

  it('finds an event with a wrong link', async () => {
    const events = await chain()
    events[2]!.attributes.previousHash = events[0]!.attributes.hash
    events[2]!.attributes.hash = await auditHash(events[2]!)
    expect(await verifyAuditChain(events)).toMatchObject({ ok: false, seq: 3, reason: 'link' })
  })

  it('does not cover the trace with the hash, because a trace is not a fact of the record', async () => {
    const events = await chain()
    events[0]!.attributes.traceparent = '00-other-01'
    expect(await verifyAuditChain(events)).toEqual({ ok: true, count: 3 })
  })
})
