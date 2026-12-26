import { describe, expect, it } from 'vitest'
import type { Connection } from '@dovetail-ts/core'
import type { FeedMessage, StoreOp, WebhookDeliveryAttributes } from '@dovetail-ts/protocol'
import { LiveWebhooks } from '../src/webhooks.ts'
import type { LiveWebhooksOptions } from '../src/webhooks.ts'

/** The part of a connection that `LiveWebhooks` uses. A test sends the feeds and the resets. */
class Feeds {
  feeds = new Map<string, Set<(message: FeedMessage) => void>>()
  resets = new Map<string, Set<() => void>>()
  held: string[] = []

  onFeed(room: string, listener: (message: FeedMessage) => void): () => void {
    const set = this.feeds.get(room) ?? new Set()
    this.feeds.set(room, set.add(listener))
    return () => set.delete(listener)
  }

  onReset(room: string, listener: () => void): () => void {
    const set = this.resets.get(room) ?? new Set()
    this.resets.set(room, set.add(listener))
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

  reset(room: string): void {
    for (const listener of this.resets.get(room) ?? []) listener()
  }
}

let minute = 0

/** A delivery. Each new delivery is one minute newer than the one before. */
function resource(id: string, attributes: Partial<WebhookDeliveryAttributes> = {}) {
  return {
    type: 'webhook-delivery',
    id,
    attributes: {
      direction: 'out',
      state: 'pending',
      event: 'invoice.paid',
      peer: 'crm',
      url: 'https://crm.example.com/hooks',
      attempts: 0,
      maxAttempts: 6,
      status: null,
      error: null,
      createdAt: new Date(Date.UTC(2026, 11, 11, 12, ++minute)).toISOString(),
      nextAttemptAt: null,
      finishedAt: null,
      durationMs: null,
      traceparent: null,
      ...attributes,
    },
  }
}

const upsert = (id: string, attributes: Partial<WebhookDeliveryAttributes> = {}): StoreOp => ({
  op: 'upsert',
  document: { data: resource(id, attributes) },
})

function world(rooms: string | string[], options: LiveWebhooksOptions = {}) {
  const feeds = new Feeds()
  const live = new LiveWebhooks(feeds as unknown as Connection, rooms, options)
  return { feeds, live }
}

const ids = (live: LiveWebhooks) => live.deliveries.map(found => found.id)

describe('LiveWebhooks', () => {
  it('joins its rooms, and leaves them on destroy', () => {
    const { feeds, live } = world(['webhooks', 'team:1'])
    expect(feeds.held).toEqual(['webhooks', 'team:1'])
    live.destroy()
    expect(feeds.held).toEqual([])
  })

  it('has the deliveries of its rooms, the newest first', () => {
    const { feeds, live } = world('webhooks')
    feeds.send('webhooks', upsert('d1'), upsert('d2', { direction: 'in', url: null }))
    feeds.send('webhooks', { op: 'upsert', document: { data: { type: 'note', id: 'n1' } } })
    expect(ids(live)).toEqual(['d2', 'd1'])
    expect(live.get('d2')?.attributes.direction).toBe('in')
    expect(live.inbox.map(found => found.id)).toEqual(['d2'])
    expect(live.outbox.map(found => found.id)).toEqual(['d1'])
  })

  it('keeps the place of a delivery when its state changes', () => {
    const { feeds, live } = world('webhooks')
    const first = resource('d1')
    feeds.send('webhooks', { op: 'upsert', document: { data: first } }, upsert('d2'))
    const failed = { ...first.attributes, state: 'failed' as const, attempts: 6, error: 'HTTP 500' }
    feeds.send('webhooks', { op: 'upsert', document: { data: { ...first, attributes: failed } } })
    expect(ids(live)).toEqual(['d2', 'd1'])
    expect(live.failed.map(found => found.id)).toEqual(['d1'])
    expect(live.waiting.map(found => found.id)).toEqual(['d2'])
  })

  it('drops a deleted delivery, and the deliveries of a room on a reset', () => {
    const { feeds, live } = world(['webhooks', 'team:1'])
    feeds.send('webhooks', upsert('d1'), upsert('d2'))
    feeds.send('team:1', upsert('d2'), upsert('d3'))
    feeds.send('webhooks', { op: 'delete', ref: { type: 'webhook-delivery', id: 'd1' } })
    expect(ids(live)).toEqual(['d3', 'd2'])
    feeds.reset('team:1')
    expect(ids(live)).toEqual(['d2'])
  })

  it('tells a listener when a delivery fails here', () => {
    const { feeds, live } = world('webhooks')
    const seen: string[] = []
    const stop = live.onFail(delivery => seen.push(delivery.id))
    // A delivery that was failed at the join is not news.
    feeds.send('webhooks', upsert('old', { state: 'failed' }), upsert('d1'))
    feeds.send('webhooks', upsert('d1', { state: 'retrying' }))
    feeds.send('webhooks', upsert('d1', { state: 'failed' }))
    expect(seen).toEqual(['d1'])
    stop()
    feeds.send('webhooks', upsert('d2'), upsert('d2', { state: 'failed' }))
    expect(seen).toEqual(['d1'])
  })

  it('asks the server for one more attempt', async () => {
    const calls: [string, RequestInit | undefined][] = []
    const answer = resource('d1', { state: 'delivered', attempts: 2, status: 200 })
    const { feeds, live } = world('webhooks', {
      url: '/dovetail/webhooks',
      getToken: () => 't1',
      fetch: (url, init) => {
        calls.push([url, init])
        return Promise.resolve(Response.json({ data: answer }))
      },
    })
    feeds.send('webhooks', upsert('d1', { state: 'failed' }))
    expect(live.canRetry).toBe(true)
    expect(await live.retry('d1')).toBe(true)
    expect(calls[0]?.[0]).toBe('/dovetail/webhooks')
    expect(calls[0]?.[1]?.method).toBe('POST')
    expect(calls[0]?.[1]?.headers).toMatchObject({ authorization: 'Bearer t1' })
    expect(JSON.parse(String(calls[0]?.[1]?.body))).toEqual({ action: 'retry', id: 'd1' })
    // The answer shows before the feed sends it.
    expect(live.get('d1')?.attributes.state).toBe('delivered')
    expect(live.error).toBeNull()
  })

  it('keeps the message of a retry that the server refuses', async () => {
    const { live } = world('webhooks', {
      url: '/dovetail/webhooks',
      fetch: () =>
        Promise.resolve(Response.json({ errors: [{ title: 'Forbidden' }] }, { status: 403 })),
    })
    expect(await live.retry('d1')).toBe(false)
    expect(live.error).toBe('Forbidden')
  })

  it('cannot retry with no URL', async () => {
    const { live } = world('webhooks')
    expect(live.canRetry).toBe(false)
    expect(await live.retry('d1')).toBe(false)
    expect(live.error).toContain('webhooks.url')
  })
})
