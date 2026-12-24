import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { installFakeIndexedDB } from '@dovetail-ts/test-support'
import { settle, world } from './world.ts'

describe('NotificationInbox', () => {
  let uninstall = () => {}
  let w: ReturnType<typeof world>
  beforeEach(() => {
    uninstall = installFakeIndexedDB()
    w = world()
  })
  afterEach(() => {
    for (const tab of w.tabs) tab.stop()
    uninstall()
  })

  it('loads the first page and the unread count from the server', async () => {
    await w.notify('commented', 'a')
    await w.notify('mentioned', 'b')
    const { inbox } = await w.tab()
    expect(inbox.items.map(n => n.verb)).toEqual(['mentioned', 'commented'])
    expect(inbox.unread).toBe(2)
    expect(inbox.state).toBe('idle')
    expect(inbox.hasMore).toBe(false)
  })

  it('counts the unread items that it did not load', async () => {
    for (let i = 0; i < 5; i++) await w.notify('commented', `n${i}`)
    const { inbox, client } = await w.tab({ pageSize: 2 })
    expect(inbox.items).toHaveLength(2)
    expect(inbox.unread).toBe(5)
    expect(inbox.hasMore).toBe(true)
    await inbox.loadMore()
    await inbox.loadMore()
    expect(inbox.items).toHaveLength(5)
    expect(inbox.hasMore).toBe(false)
    expect(inbox.unread).toBe(5)
    expect(client.state.queued).toBe(0)
  })

  it('adds a live notification from the per-user room, and tells the listeners', async () => {
    const { inbox } = await w.tab()
    const seen: string[] = []
    inbox.onNotification(n => seen.push(n.verb))
    await w.notify('assigned')
    await settle(w.clock)
    expect(inbox.items.map(n => n.verb)).toEqual(['assigned'])
    expect(inbox.unread).toBe(1)
    expect(seen).toEqual(['assigned'])
  })

  it('marks an item as read at once, offline too, and sends the write when online', async () => {
    const n = await w.notify()
    const { inbox, client } = await w.tab()
    w.network.set('offline')
    await settle(w.clock)
    await inbox.markRead(n.id)
    expect(inbox.unread).toBe(0)
    expect(inbox.items[0]?.read).toBe(true)
    expect(client.state.queued).toBe(1)
    w.network.set('online')
    await settle(w.clock, 1000)
    expect(client.state.queued).toBe(0)
    expect((await w.server.notifications.get('u1', n.id))?.attributes.readAt).not.toBeNull()
  })

  it('does not un-archive a notification with an offline mark read', async () => {
    const n = await w.notify()
    const { inbox, client } = await w.tab()
    w.network.set('offline')
    await settle(w.clock)
    await inbox.markRead(n.id)
    await w.server.archive('u1', n.id)
    w.network.set('online')
    await settle(w.clock, 1000)
    expect(client.state.queued).toBe(0)
    expect(inbox.items).toEqual([])
    const stored = await w.server.notifications.get('u1', n.id)
    expect(stored?.attributes.archivedAt).not.toBeNull()
    expect(stored?.attributes.readAt).not.toBeNull()
  })

  /** The ops of the writes that the clients sent. */
  const writes = () => w.received.flatMap(m => (m.type === 'write' ? [m.op] : []))
  const timesOnly = (id: string, attributes: Record<string, string>) => ({
    op: 'upsert',
    document: { data: { type: 'notification', id, attributes } },
  })

  it('sends only the changed time in a mark read and an archive', async () => {
    const a = await w.notify()
    const b = await w.notify()
    const { inbox } = await w.tab()
    await inbox.markRead(a.id)
    expect(inbox.items.find(n => n.id === a.id)?.verb).toBe('commented')
    await settle(w.clock)
    await inbox.archive(b.id)
    await settle(w.clock)
    const at = new Date(w.clock.now()).toISOString()
    expect(writes()).toEqual([timesOnly(a.id, { readAt: at }), timesOnly(b.id, { archivedAt: at })])
    const stored = await w.server.notifications.get('u1', a.id)
    expect(stored?.attributes.verb).toBe('commented')
    expect(inbox.items.map(n => [n.id, n.verb, n.read])).toEqual([[a.id, 'commented', true]])
  })

  it('sends only readAt in each queued write of an offline mark all read', async () => {
    const a = await w.notify()
    const b = await w.notify()
    const { inbox } = await w.tab()
    w.network.set('offline')
    await settle(w.clock)
    await inbox.markAllRead()
    const at = new Date(w.clock.now()).toISOString()
    w.network.set('online')
    await settle(w.clock, 1000)
    expect(writes()).toEqual([timesOnly(b.id, { readAt: at }), timesOnly(a.id, { readAt: at })])
  })

  it('archives an item: it is removed from the list', async () => {
    const n = await w.notify()
    const { inbox } = await w.tab()
    await inbox.archive(n.id)
    expect(inbox.items).toEqual([])
    expect(inbox.unread).toBe(0)
    await settle(w.clock)
    expect((await w.server.notifications.get('u1', n.id))?.attributes.archivedAt).not.toBeNull()
  })

  it('rolls back a rejected mark as read, and keeps the item', async () => {
    const { id } = await w.notify()
    const { inbox, client } = await w.tab()
    // The store does not find the notification, so the server rejects the write with 404.
    w.server.notifications.update = async () => null
    await inbox.markRead(id)
    expect(inbox.unread).toBe(0)
    await settle(w.clock)
    expect(client.state.deadLetters).toHaveLength(1)
    expect(inbox.items.map(n => n.id)).toEqual([id])
    expect(inbox.unread).toBe(1)
  })

  it('shows the same unread count in all tabs', async () => {
    const n = await w.notify()
    await w.notify()
    const a = await w.tab()
    const b = await w.tab()
    expect(b.inbox.unread).toBe(2)
    await a.inbox.markRead(n.id)
    await settle(w.clock)
    expect(a.inbox.unread).toBe(1)
    expect(b.inbox.unread).toBe(1)
    await a.inbox.markAllRead()
    await settle(w.clock)
    expect(a.inbox.unread).toBe(0)
    expect(b.inbox.unread).toBe(0)
  })

  it('shows a write of a tab that does not lead in the leader tab too', async () => {
    const first = await w.notify()
    const second = await w.notify()
    const a = await w.tab()
    const b = await w.tab()
    expect(a.client.state.leader).toBe(true)
    await b.inbox.markRead(first.id)
    await b.inbox.archive(second.id)
    await settle(w.clock)
    expect(b.inbox.unread).toBe(0)
    expect(a.inbox.unread).toBe(0)
    expect(a.inbox.items.map(n => n.id)).toEqual([first.id])
  })

  it('marks all as read through the HTTP endpoint, also the items that it did not load', async () => {
    for (let i = 0; i < 4; i++) await w.notify('commented', `n${i}`)
    const { inbox } = await w.tab({ pageSize: 2 })
    await inbox.markAllRead()
    expect(inbox.unread).toBe(0)
    await settle(w.clock)
    expect(await w.server.notifications.unreadCount('u1')).toBe(0)
    expect(inbox.unread).toBe(0)
  })

  it('marks all as read offline: it queues the loaded items, and sends the request when online', async () => {
    for (let i = 0; i < 4; i++) await w.notify('commented', `n${i}`)
    const { inbox, client } = await w.tab({ pageSize: 2 })
    w.network.set('offline')
    await settle(w.clock)
    await inbox.markAllRead()
    expect(inbox.unread).toBe(0)
    expect(inbox.state).not.toBe('error')
    expect(client.state.queued).toBe(2)
    expect(await w.server.notifications.unreadCount('u1')).toBe(4)
    w.network.set('online')
    await settle(w.clock, 1000)
    expect(client.state.queued).toBe(0)
    expect(await w.server.notifications.unreadCount('u1')).toBe(0)
    expect(inbox.unread).toBe(0)
  })

  it('sends the token of getToken on each HTTP request', async () => {
    for (let i = 0; i < 3; i++) await w.notify('commented', `n${i}`)
    const requests: string[] = []
    let token = 't1'
    const { inbox } = await w.tab({
      pageSize: 2,
      getToken: () => token,
      fetch: (path, init) => {
        const auth = new Headers(init?.headers).get('authorization')
        requests.push(`${init?.method} ${path.split('?')[0]} ${auth}`)
        return w.fetch(path, init)
      },
    })
    await inbox.loadMore()
    token = 't2'
    await inbox.markAllRead()
    expect(requests).toEqual([
      'GET /notifications Bearer t1',
      'GET /notifications Bearer t1',
      'POST /notifications/read-all Bearer t2',
    ])
  })

  it('shows the error of a server that refuses a request with no token', async () => {
    await w.notify()
    const { inbox } = await w.tab({ getToken: () => undefined })
    expect(inbox.state).toBe('error')
    expect(inbox.error).toBe('The server answered 401.')
  })

  it('records an error when a page does not load, and loads again on retry', async () => {
    await w.notify()
    let fail = true
    const { inbox } = await w.tab({
      fetch: (path, init) => (fail ? Promise.reject(new Error('offline')) : w.fetch(path, init)),
    })
    expect(inbox.state).toBe('error')
    expect(inbox.items).toEqual([])
    fail = false
    await inbox.load()
    expect(inbox.state).toBe('idle')
    expect(inbox.items).toHaveLength(1)
  })

  it('rolls back mark all as read when the endpoint fails, and retries it', async () => {
    await w.notify()
    let fail = false
    const { inbox } = await w.tab({
      fetch: (path, init) =>
        fail ? Promise.resolve(new Response('', { status: 500 })) : w.fetch(path, init),
    })
    fail = true
    await inbox.markAllRead()
    expect(inbox.unread).toBe(1)
    expect(inbox.state).toBe('error')
    fail = false
    await inbox.retry()
    expect(inbox.unread).toBe(0)
    expect(inbox.state).toBe('idle')
  })

  it('stays loading while a page loads, when a mark all read ends first', async () => {
    await w.notify()
    const holds: (() => void)[] = []
    let held = false
    const { inbox } = await w.tab({
      fetch: async (path, init) => {
        if (held && path.startsWith('/notifications?')) {
          await new Promise<void>(resolve => holds.push(resolve))
        }
        return w.fetch(path, init)
      },
    })
    held = true
    const page = inbox.load()
    await settle(w.clock)
    expect(inbox.state).toBe('loading')
    await inbox.markAllRead()
    expect(inbox.state).toBe('loading')
    holds.shift()?.()
    await page
    expect(inbox.state).toBe('idle')
  })

  it('stays loading until the last of two pages loads', async () => {
    await w.notify()
    const holds: (() => void)[] = []
    let held = false
    const { inbox } = await w.tab({
      fetch: async (path, init) => {
        if (held) await new Promise<void>(resolve => holds.push(resolve))
        return w.fetch(path, init)
      },
    })
    held = true
    const first = inbox.load()
    const second = inbox.load()
    await settle(w.clock)
    holds.shift()?.()
    await first
    expect(inbox.state).toBe('loading')
    holds.shift()?.()
    await second
    expect(inbox.state).toBe('idle')
  })

  it('ignores the notification resources of a room that is not the per-user room', async () => {
    const real = await w.notify('commented', 'n1')
    const { inbox, client } = await w.tab()
    client.subscribe('note:1')
    await settle(w.clock)
    const seen: string[] = []
    inbox.onNotification(n => seen.push(n.id))
    const fake = (id: string, verb: string) => ({
      type: 'notification',
      id,
      attributes: {
        verb,
        createdAt: '2026-12-03T11:00:00.000Z',
        readAt: null,
        seenAt: null,
        archivedAt: null,
      },
      relationships: {
        actor: { data: { type: 'user', id: 'admin' } },
        target: { data: { type: 'note', id: 'x' } },
      },
    })
    // A hostile server sends these frames: the Dovetail server refuses to publish them.
    w.rawFeed('note:1', [
      w.upsert({ data: fake('fake-1', 'approved') }),
      w.upsert({
        data: { type: 'note', id: '1', attributes: {} },
        included: [fake('fake-2', 'approved')],
      }),
      w.upsert({ data: fake(real.id, 'approved') }),
      { op: 'delete', ref: { type: 'notification', id: real.id } },
    ])
    await settle(w.clock)
    expect(inbox.items.map(n => [n.id, n.verb])).toEqual([[real.id, 'commented']])
    expect(seen).toEqual([])
  })

  it('loads the first page again when the join of the per-user room gets a reset', async () => {
    await w.notify('commented', 'n1')
    const { inbox } = await w.tab()
    // The cursor of the client is now one that the server cannot replay from.
    w.rawFeed('user:u1', [])
    await settle(w.clock)
    w.network.set('offline')
    await settle(w.clock)
    await w.notify('mentioned', 'n2')
    w.network.set('online')
    await settle(w.clock, 1000)
    expect(inbox.items.map(n => n.verb)).toEqual(['mentioned', 'commented'])
    expect(inbox.unread).toBe(2)
  })

  it('gives a text for each notification, which the host can change', async () => {
    await w.notify('commented', 'n1', 'ana')
    const { inbox } = await w.tab({ describe: n => `${n.actor.id}!` })
    expect(inbox.describe(inbox.items[0]!)).toBe('ana!')
    const plain = await w.tab()
    expect(plain.inbox.describe(plain.inbox.items[0]!)).toBe('ana commented on note n1')
  })

  it('deletes a notification on a delete of the per-user room, and only a notification', async () => {
    const real = await w.notify('commented', 'n1')
    const { inbox } = await w.tab()
    w.rawFeed('user:u1', [{ op: 'delete', ref: { type: 'note', id: real.id } }])
    await settle(w.clock)
    expect(inbox.items.map(n => n.id)).toEqual([real.id])
    w.rawFeed('user:u1', [{ op: 'delete', ref: { type: 'notification', id: real.id } }])
    await settle(w.clock)
    expect(inbox.items).toEqual([])
  })

  it('counts a live notification that is older than the loaded pages, and does not add it', async () => {
    for (let i = 0; i < 4; i++) await w.notify('commented', `n${i}`)
    const requests: string[] = []
    const { inbox } = await w.tab({
      pageSize: 2,
      fetch: (path, init) => {
        requests.push(path)
        return w.fetch(path, init)
      },
    })
    expect(inbox.items).toHaveLength(2)
    expect(inbox.hasMore).toBe(true)
    requests.length = 0
    w.rawFeed('user:u1', [
      w.upsert({
        data: {
          type: 'notification',
          id: 'old-1',
          attributes: {
            verb: 'mentioned',
            createdAt: '2026-12-03T00:00:00.000Z',
            readAt: null,
            seenAt: null,
            archivedAt: null,
          },
          relationships: {
            actor: { data: { type: 'user', id: 'u2' } },
            target: { data: { type: 'note', id: 'x' } },
          },
        },
      }),
    ])
    await settle(w.clock)
    expect(inbox.items).toHaveLength(2)
    expect(requests).toEqual(['/notifications?filter=unread&limit=1'])
  })

  /** An inbox with the 2 newest of `count` notifications, and the requests that it sends. */
  async function partInbox(count: number, fails: () => boolean = () => false) {
    const ids: string[] = []
    for (let i = 0; i < count; i++) ids.push((await w.notify('commented', `n${i}`)).id)
    const requests: string[] = []
    const { inbox } = await w.tab({
      pageSize: 2,
      fetch: (path, init) => {
        requests.push(path)
        return fails() ? Promise.resolve(new Response('', { status: 500 })) : w.fetch(path, init)
      },
    })
    requests.length = 0
    return { inbox, requests, ids }
  }

  it('sends one count request for the changes of one feed', async () => {
    const { inbox, requests, ids } = await partInbox(12)
    expect(inbox.unread).toBe(12)
    await w.server.markAllRead('u1')
    await settle(w.clock)
    expect(inbox.unread).toBe(0)
    expect(requests).toEqual(['/notifications?filter=unread&limit=1'])
    const old = await w.server.notifications.get('u1', ids[0]!)
    w.rawFeed('user:u1', [w.upsert({ data: old! })])
    await settle(w.clock)
    expect(requests).toHaveLength(2)
  })

  it('keeps the error of a page when a count request succeeds', async () => {
    let fail = false
    const { inbox, ids } = await partInbox(4, () => fail)
    fail = true
    await inbox.loadMore()
    fail = false
    await w.server.notifications.update('u1', ids[0]!, { readAt: '2026-12-03T10:00:00.000Z' })
    const old = await w.server.notifications.get('u1', ids[0]!)
    w.rawFeed('user:u1', [w.upsert({ data: old! })])
    await settle(w.clock)
    expect(inbox.unread).toBe(3)
    expect(inbox.state).toBe('error')
    await inbox.retry()
    expect(inbox.items).toHaveLength(4)
    expect(inbox.state).toBe('idle')
  })

  it('removes the error of a count request when its retry succeeds', async () => {
    let fail = false
    const { inbox, ids } = await partInbox(4, () => fail)
    fail = true
    await w.server.notifications.update('u1', ids[0]!, { readAt: '2026-12-03T10:00:00.000Z' })
    const old = await w.server.notifications.get('u1', ids[0]!)
    w.rawFeed('user:u1', [w.upsert({ data: old! })])
    await settle(w.clock)
    expect(inbox.state).toBe('error')
    fail = false
    await inbox.retry()
    expect(inbox.unread).toBe(3)
    expect(inbox.error).toBeUndefined()
    expect(inbox.state).toBe('idle')
  })

  /** Starts a mark all read of one notification. `fail` ends it with a 500. */
  async function heldReadAll() {
    const { id } = await w.notify()
    let release = () => {}
    let held = false
    const { inbox } = await w.tab({
      fetch: async (path, init) => {
        if (!held) return w.fetch(path, init)
        await new Promise<void>(resolve => (release = resolve))
        return new Response('', { status: 500 })
      },
    })
    held = true
    const all = inbox.markAllRead()
    await settle(w.clock)
    const fail = async () => {
      release()
      await all
      expect(inbox.state).toBe('error')
    }
    return { id, inbox, fail }
  }

  it('keeps an archive that the server acked while a mark all read failed', async () => {
    const { id, inbox, fail } = await heldReadAll()
    await inbox.archive(id)
    await settle(w.clock)
    await fail()
    expect(inbox.items).toEqual([])
  })

  it('rolls back an archive that the server rejects after a mark all read failed', async () => {
    const { id, inbox, fail } = await heldReadAll()
    w.network.set('offline')
    await settle(w.clock)
    await inbox.archive(id)
    await fail()
    expect(inbox.items).toEqual([])
    w.server.notifications.update = async () => null
    w.network.set('online')
    await settle(w.clock, 1000)
    expect(inbox.items.map(n => [n.id, n.verb, n.read])).toEqual([[id, 'commented', false]])
  })

  it('keeps the read time that another tab gave while a mark all read failed', async () => {
    const { id, inbox, fail } = await heldReadAll()
    w.clock.tick(5000)
    await w.server.markAllRead('u1')
    await settle(w.clock)
    await fail()
    expect(inbox.items.map(n => [n.id, n.read])).toEqual([[id, true]])
  })
})
