import { describe, expect, it } from 'vitest'
import type { Connection } from '@dovetail-ts/core'
import { auditCanonical } from '@dovetail-ts/protocol'
import type { AuditResource, FeedMessage, StoreOp } from '@dovetail-ts/protocol'
import { LiveAudit, auditChanges, auditValue, checkAuditEvents } from '../src/audit.ts'

/** The part of a connection that `LiveAudit` uses. A test sends the feeds. */
class Feeds {
  feeds = new Map<string, Set<(message: FeedMessage) => void>>()
  held: string[] = []

  onFeed(room: string, listener: (message: FeedMessage) => void): () => void {
    const set = this.feeds.get(room) ?? new Set()
    this.feeds.set(room, set.add(listener))
    return () => set.delete(listener)
  }

  retain(room: string): () => void {
    this.held.push(room)
    return () => void this.held.splice(this.held.indexOf(room), 1)
  }

  send(room: string, ...ops: StoreOp[]): void {
    for (const listener of this.feeds.get(room) ?? [])
      listener({ type: 'feed', room, cursor: 'c1', ops })
  }
}

async function sha(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

/** A chain of `count` events of one record, the oldest first, with real hashes. */
async function chain(count: number, target = '1'): Promise<AuditResource[]> {
  const events: AuditResource[] = []
  for (let seq = 1; seq <= count; seq++) {
    const event: AuditResource = {
      type: 'audit-event',
      id: `${target}-e${seq}`,
      attributes: {
        action: seq === 1 ? 'created' : 'updated',
        at: new Date(Date.UTC(2026, 11, 11, 9, seq)).toISOString(),
        changes: seq === 1 ? null : { title: [`v${seq - 1}`, `v${seq}`] },
        summary: null,
        metadata: {},
        seq,
        previousHash: events.at(-1)?.attributes.hash ?? null,
        hash: '',
        traceparent: null,
      },
      relationships: {
        actor: { data: { type: 'user', id: 'u1' } },
        target: { data: { type: 'note', id: target } },
      },
    }
    event.attributes.hash = await sha(auditCanonical(event))
    events.push(event)
  }
  return events
}

const upsert = (data: AuditResource | AuditResource[]): StoreOp => ({
  op: 'upsert',
  document: { data },
})

function world(rooms: string | string[]) {
  const feeds = new Feeds()
  const live = new LiveAudit(feeds as unknown as Connection, rooms)
  return { feeds, live }
}

const ids = (events: readonly AuditResource[]) => events.map(event => event.id)

describe('LiveAudit', () => {
  it('holds its rooms, and has their events, the newest first', async () => {
    const [one, two, three] = await chain(3)
    const { feeds, live } = world(['audit:note:1', 'team:7'])
    expect(feeds.held).toEqual(['audit:note:1', 'team:7'])
    feeds.send('audit:note:1', upsert([one!, two!]))
    feeds.send('team:7', upsert(three!))
    feeds.send('other', upsert(one!))
    expect(ids(live.events)).toEqual(['1-e3', '1-e2', '1-e1'])
    expect(live.oldest?.id).toBe('1-e1')
  })

  it('has one entry for an event that comes two times, and ignores other records', async () => {
    const [one] = await chain(1)
    const { feeds, live } = world(['audit:note:1', 'team:7'])
    feeds.send('audit:note:1', upsert(one!))
    feeds.send('team:7', upsert(one!))
    feeds.send(
      'team:7',
      { op: 'upsert', document: { data: { type: 'note', id: '1', attributes: {} } } },
      { op: 'upsert', document: { data: null } },
      { op: 'delete', ref: { type: 'audit-event', id: one!.id } },
    )
    expect(ids(live.events)).toEqual(['1-e1'])
  })

  it('tells each new live event to its listeners, one time', async () => {
    const [one, two] = await chain(2)
    const { feeds, live } = world('audit:note:1')
    const seen: string[] = []
    const stop = live.onEvent(event => seen.push(event.id))
    feeds.send('audit:note:1', upsert(one!))
    feeds.send('audit:note:1', upsert(one!))
    expect(seen).toEqual(['1-e1'])
    stop()
    feeds.send('audit:note:1', upsert(two!))
    expect(seen).toEqual(['1-e1'])
  })

  it('adds older events from the API of the app', async () => {
    const [one, two, three] = await chain(3)
    const { feeds, live } = world('audit:note:1')
    feeds.send('audit:note:1', upsert(three!))
    const { add } = live
    add([two!, one!, { type: 'note', id: 'x' } as unknown as AuditResource])
    expect(ids(live.events)).toEqual(['1-e3', '1-e2', '1-e1'])
  })

  it('checks its events, and has the ids of the wrong ones', async () => {
    const events = await chain(3)
    const { live } = world('audit:note:1')
    live.add(events)
    expect(await live.check()).toEqual([])
    events[1] = { ...events[1]!, attributes: { ...events[1]!.attributes, action: 'approved' } }
    live.add(events)
    await live.check()
    expect(live.broken).toEqual(['1-e2'])
  })

  it('stops', async () => {
    const [one] = await chain(1)
    const { feeds, live } = world('audit:note:1')
    live.destroy()
    feeds.send('audit:note:1', upsert(one!))
    expect(live.events).toEqual([])
    expect(feeds.held).toEqual([])
  })
})

describe('checkAuditEvents', () => {
  it('passes whole chains of more than one record, in any order', async () => {
    const events = [...(await chain(3)), ...(await chain(2, '2'))].reverse()
    expect(await checkAuditEvents(events)).toEqual([])
  })

  it('passes a part of a chain, and a chain with a gap', async () => {
    const [, two, three, , five] = await chain(5)
    expect(await checkAuditEvents([two!, three!, five!])).toEqual([])
  })

  it('finds an event that does not link to the one before it', async () => {
    const [one, two, three] = await chain(3)
    const forged: AuditResource = {
      ...two!,
      attributes: { ...two!.attributes, previousHash: 'other' },
    }
    forged.attributes.hash = await sha(auditCanonical(forged))
    expect(await checkAuditEvents([one!, forged, three!])).toEqual(['1-e2', '1-e3'])
  })

  it('finds a second event at one place of a chain', async () => {
    const [one] = await chain(1)
    const twin: AuditResource = { ...one!, id: 'twin', attributes: { ...one!.attributes } }
    twin.attributes.hash = await sha(auditCanonical(twin))
    expect(await checkAuditEvents([one!, twin])).toEqual(['twin'])
  })
})

describe('auditChanges and auditValue', () => {
  it('gives the changed fields of an event', async () => {
    const [one, two] = await chain(2)
    expect(auditChanges(one!)).toEqual([])
    expect(auditChanges(two!)).toEqual([{ field: 'title', before: 'v1', after: 'v2' }])
  })

  it('gives a value as text', () => {
    expect(auditValue('Plan')).toBe('Plan')
    expect(auditValue(7)).toBe('7')
    expect(auditValue(true)).toBe('true')
    expect(auditValue({ a: [1] })).toBe('{"a":[1]}')
    expect(auditValue(null)).toBe('—')
    expect(auditValue('', 'none')).toBe('none')
  })
})
