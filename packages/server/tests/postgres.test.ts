// The Postgres stores and bus (ADR 0028), on PGlite: Postgres in WebAssembly, in the process of
// the test. Two servers on one PGlite act as two instances of one app.
import { PGlite } from '@electric-sql/pglite'
import { EventEmitter } from 'node:events'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { userRoom } from '@dovetail-ts/protocol'
import type { ClientTransport, ServerMessage, StoreOp } from '@dovetail-ts/protocol'
import { FakeHub } from '../../test-support/src/index.ts'
import { createDovetailServer } from '../src/index.ts'
import type { BusMessage, DovetailServer, DovetailServerOptions } from '../src/index.ts'
import {
  POSTGRES_SCHEMA,
  PostgresDocPersistence,
  PostgresNotificationStore,
  PostgresServerBus,
  migrate,
  pgListener,
} from '../src/postgres.ts'
import type { PgNotification, PgNotifyingClient, PgQueryable, PgRow } from '../src/postgres.ts'
import {
  b64,
  docPersistenceCases,
  joinBytes,
  notification,
  notificationStoreCases,
} from './store-cases.ts'

let db: PGlite

beforeAll(async () => {
  db = await PGlite.create()
  await migrate(db)
})

afterAll(async () => {
  await db.close()
})

/** Empties the tables, so each case starts with no rows. */
async function empty() {
  await db.exec(
    'truncate dovetail_docs, dovetail_doc_updates, dovetail_notifications, dovetail_bus',
  )
}

describe('migrate', () => {
  it('makes the tables, and a second call keeps them and their rows', async () => {
    await empty()
    const docs = new PostgresDocPersistence(db)
    const feed = new PostgresNotificationStore(db)
    const row = notification('n1', '2026-12-03T10:00:00.000Z')
    await docs.append('r', 'd', b64('ab'))
    await feed.add('u1', row)
    await migrate(db)
    expect(await docs.load('r', 'd')).toEqual([b64('ab')])
    expect(await feed.get('u1', 'n1')).toEqual(row)
    const { rows } = await db.query<{ name: string }>(
      "select table_name as name from information_schema.tables where table_name like 'dovetail_%' order by 1",
    )
    expect(rows.map(r => r.name)).toEqual([
      'dovetail_bus',
      'dovetail_doc_updates',
      'dovetail_docs',
      'dovetail_notifications',
    ])
    expect(POSTGRES_SCHEMA).toContain('create table if not exists dovetail_docs')
  })
})

notificationStoreCases('PostgresNotificationStore', async () => {
  await empty()
  return new PostgresNotificationStore(db)
})

docPersistenceCases('PostgresDocPersistence', async options => {
  await empty()
  return new PostgresDocPersistence(db, options)
})

describe('PostgresDocPersistence', () => {
  it('keeps the size of a document over the appends of two stores', async () => {
    await empty()
    const one = new PostgresDocPersistence(db, { maxDocBytes: 8 })
    const two = new PostgresDocPersistence(db, { maxDocBytes: 8 })
    await Promise.all([one.append('r', 'd', 'AAEC'), two.append('r', 'd', 'AAED')])
    await expect(one.append('r', 'd', 'A')).rejects.toThrow('larger than 8 bytes')
    expect([...(await two.load('r', 'd'))].sort()).toEqual(['AAEC', 'AAED'])
  })

  it('keeps an append that comes between the load and the write of a compaction', async () => {
    await empty()
    const other = new PostgresDocPersistence(db)
    // Another instance appends after the compaction loaded the updates.
    const late: PgQueryable = {
      query: async <R extends PgRow>(text: string, params?: unknown[]) => {
        if (text.trimStart().startsWith('with old')) await other.append('r', 'd', b64('ef'))
        return db.query<R>(text, params)
      },
    }
    const docs = new PostgresDocPersistence(late, { maxDocBytes: 12 })
    await docs.append('r', 'd', b64('ab'))
    await docs.append('r', 'd', b64('cd'))
    expect(await docs.compact('r', 'd', joinBytes)).toBe(true)
    expect(await docs.load('r', 'd')).toEqual([b64('abcd'), b64('ef')])
    // 8 + 4 bytes: the size counts the late append too.
    await expect(docs.append('r', 'd', 'A')).rejects.toThrow('larger than 12 bytes')
  })

  it('locks the updates that a compaction changes, so a second one waits for it', async () => {
    await empty()
    // PGlite runs one statement at a time, so two compactions cannot overlap here. The plan of
    // the statement shows the lock.
    const plans: string[] = []
    const explained: PgQueryable = {
      query: async <R extends PgRow>(text: string, params?: unknown[]) => {
        if (text.trimStart().startsWith('with old')) {
          const { rows } = await db.query<Record<string, string>>(`explain ${text}`, params)
          plans.push(rows.map(row => Object.values(row).join('')).join('\n'))
        }
        return db.query<R>(text, params)
      },
    }
    const docs = new PostgresDocPersistence(explained)
    await docs.append('r', 'd', b64('ab'))
    await docs.append('r', 'd', b64('cd'))
    expect(await docs.compact('r', 'd', joinBytes)).toBe(true)
    expect(plans).toEqual([expect.stringContaining('LockRows')])
  })

  it('does nothing in a compaction when another one took the updates', async () => {
    await empty()
    const one = new PostgresDocPersistence(db, { maxDocBytes: 16 })
    const two = new PostgresDocPersistence(db, { maxDocBytes: 16 })
    await one.append('r', 'd', b64('ab'))
    await one.append('r', 'd', b64('cd'))
    await one.append('r', 'd', b64('ef'))
    const done = await Promise.all([
      one.compact('r', 'd', joinBytes),
      two.compact('r', 'd', joinBytes),
    ])
    expect(done.filter(Boolean)).toHaveLength(1)
    expect(await one.load('r', 'd')).toEqual([b64('abcdef')])
    // 'abcdef' is 8 bytes: 8 more fit, and not 9.
    await two.append('r', 'd', b64('ghijk'))
    await expect(two.append('r', 'd', 'A')).rejects.toThrow('larger than 16 bytes')
  })
})

const upsert = (title: string): StoreOp => ({
  op: 'upsert',
  document: { data: { type: 'note', id: '1', attributes: { title } } },
})

/** A feed message of another server. A long title makes a large message. */
const feed = (room: string, title = 'Plan'): BusMessage => ({
  type: 'feed',
  server: 'other',
  room,
  ops: [upsert(title)],
})

/** Waits for the bus: the NOTIFY of PGlite comes after the query that sent it. */
const settle = () => new Promise(resolve => setTimeout(resolve, 50))

describe('PostgresServerBus', () => {
  const buses: PostgresServerBus[] = []
  afterEach(async () => {
    for (const bus of buses.splice(0)) await bus.close()
  })

  async function open(
    options: { onError?: (error: unknown) => void; maxPayload?: number; db?: PgQueryable } = {},
  ) {
    const bus = await PostgresServerBus.open({ db, listener: db, ...options })
    buses.push(bus)
    return bus
  }

  it('gives each message to each bus, in the order of the sends, with large messages in a table', async () => {
    await empty()
    // The read of a large message is slow, as on a network: the next message must wait for it.
    const slow: PgQueryable = {
      query: async <R extends PgRow>(text: string, params?: unknown[]) => {
        if (text.startsWith('select body')) await new Promise(resolve => setTimeout(resolve, 30))
        return db.query<R>(text, params)
      },
    }
    const one = await open({ maxPayload: 400 })
    const two = await open({ maxPayload: 400, db: slow })
    const got: string[] = []
    two.subscribe(m => got.push(m.type === 'feed' ? m.room : ''))
    const large = feed('large', 'x'.repeat(1000))
    await Promise.all([one.publish(feed('a')), one.publish(large), one.publish(feed('b'))])
    await settle()
    expect(got).toEqual(['a', 'large', 'b'])
    const { rows } = await db.query<{ n: number }>('select count(*)::int as n from dovetail_bus')
    expect(rows[0]?.n).toBe(1)
  })

  it('deletes the large messages that are older than one hour, at the next large message', async () => {
    await empty()
    await db.query(
      "insert into dovetail_bus (body, created_at) values ('{}', now() - interval '2 hours')",
    )
    const bus = await open({ maxPayload: 100 })
    await bus.publish(feed('large', 'x'.repeat(500)))
    const { rows } = await db.query<{ n: number }>('select count(*)::int as n from dovetail_bus')
    expect(rows[0]?.n).toBe(1)
  })

  it('sends a payload that is not valid, and a missing row, to onError', async () => {
    const errors: unknown[] = []
    const bus = await open({ onError: error => errors.push(error) })
    const got: BusMessage[] = []
    bus.subscribe(m => got.push(m))
    await db.query("select pg_notify('dovetail', 'not json')")
    await db.query("select pg_notify('dovetail', '#999999')")
    await bus.publish(feed('after'))
    await settle()
    expect(errors).toHaveLength(2)
    expect(got).toEqual([feed('after')])
  })

  it('stops at close, and refuses a channel that is not a lower-case SQL name', async () => {
    const bus = await open()
    const got: BusMessage[] = []
    bus.subscribe(m => got.push(m))
    await bus.close()
    await db.query(`select pg_notify('dovetail', $1)`, [JSON.stringify(feed('late'))])
    await settle()
    expect(got).toEqual([])
    await expect(PostgresServerBus.open({ db, listener: db, channel: 'Bad-Name' })).rejects.toThrow(
      /lower-case SQL name/,
    )
  })
})

/** A client of a fake hub that keeps each message in a queue. */
async function client(hub: FakeHub, token: string, versions = [1]) {
  const transport: ClientTransport = hub.connect()
  const inbox: ServerMessage[] = []
  const waiters: ((m: ServerMessage) => void)[] = []
  transport.onMessage(m => {
    const waiter = waiters.shift()
    if (waiter) waiter(m)
    else inbox.push(m)
  })
  await transport.open()
  const next = () =>
    new Promise<ServerMessage>((resolve, reject) => {
      const m = inbox.shift()
      if (m) return resolve(m)
      waiters.push(resolve)
      setTimeout(() => reject(new Error('no message')), 1000)
    })
  transport.send({ type: 'hello', versions, token })
  const welcome = await next()
  const session = welcome.type === 'welcome' ? welcome.session : ''
  return { send: transport.send.bind(transport), next, session }
}

describe('two servers on Postgres', () => {
  const servers: DovetailServer[] = []
  const buses: PostgresServerBus[] = []
  afterEach(async () => {
    for (const server of servers.splice(0)) server.close()
    for (const bus of buses.splice(0)) await bus.close()
  })

  async function instance(options: DovetailServerOptions = {}) {
    const bus = await PostgresServerBus.open({ db, listener: db, maxPayload: 400 })
    buses.push(bus)
    const server = createDovetailServer({
      authenticate: token => ({ id: token ?? 'anonymous' }),
      onWarning: () => {},
      docs: new PostgresDocPersistence(db),
      notifications: new PostgresNotificationStore(db),
      bus,
      ...options,
    })
    servers.push(server)
    const hub = new FakeHub()
    hub.onConnection(peer => server.accept(peer))
    return { hub, server }
  }

  it('sends a write, a large doc update and a notification to the other server', async () => {
    await empty()
    const a = await instance()
    const b = await instance()
    const onA = await client(a.hub, 'ana')
    const onB = await client(b.hub, 'bo')
    for (const c of [onA, onB]) {
      c.send({ type: 'join', id: 'j', room: 'note:1' })
      await c.next()
    }
    onA.send({ type: 'write', id: 'w1', room: 'note:1', op: upsert('Plan') })
    expect(await onA.next()).toMatchObject({ type: 'ack', ref: 'w1' })
    expect(await onB.next()).toMatchObject({ type: 'feed', room: 'note:1' })

    // Over `maxPayload`: the update goes through the table, and the sync on B loads it.
    const update = btoa('x'.repeat(600))
    onA.send({ type: 'doc-update', room: 'note:1', doc: 'body', update })
    expect(await onB.next()).toMatchObject({ type: 'doc-update', doc: 'body', update })
    onB.send({ type: 'doc-sync', room: 'note:1', doc: 'body', step: 1, stateVector: '' })
    expect(await onB.next()).toMatchObject({ type: 'doc-sync', step: 2, update })

    const tab = await client(b.hub, 'bo')
    tab.send({ type: 'join', id: 'j', room: userRoom('bo') })
    await tab.next()
    await a.server.notify('bo', {
      verb: 'commented',
      actor: { type: 'user', id: 'ana' },
      target: { type: 'note', id: '1' },
    })
    expect(await tab.next()).toMatchObject({ type: 'feed', room: userRoom('bo') })
    expect(await b.server.notifications.unreadCount('bo')).toBe(1)
  })

  it('sends a large signal to its target on the other server (ADR 0033)', async () => {
    await empty()
    const a = await instance({ signals: true })
    const b = await instance({ signals: true })
    const onA = await client(a.hub, 'ana', [1, 2])
    const onB = await client(b.hub, 'bo', [1, 2])
    for (const c of [onA, onB]) {
      c.send({ type: 'join', id: 'j', room: 'meet:1' })
      await c.next()
    }
    // Over `maxPayload`: the signal goes through the table, as a large doc update does.
    const data = { description: { type: 'offer', sdp: 'v=0\r\n'.repeat(200) } }
    onA.send({ type: 'signal', id: 'g1', room: 'meet:1', to: onB.session, data })
    expect(await onB.next()).toEqual({
      type: 'signal',
      room: 'meet:1',
      from: onA.session,
      user: { id: 'ana' },
      data,
    })
  })
})

describe('pgListener', () => {
  /** A fake `pg.Client`: an EventEmitter that keeps each query. */
  class FakeClient implements PgNotifyingClient {
    readonly events = new EventEmitter()
    readonly queries: string[] = []
    ended = false

    async query(text: string) {
      this.queries.push(text)
    }

    on(event: 'notification', listener: (message: PgNotification) => void): void
    on(event: 'error', listener: (error: Error) => void): void
    on(event: 'end', listener: () => void): void
    on(event: string, listener: (value: PgNotification & Error) => void): void {
      this.events.on(event, listener)
    }

    async end() {
      this.ended = true
    }

    notify(channel: string, payload: string) {
      this.events.emit('notification', { channel, payload } satisfies PgNotification)
    }
  }

  /** A `connect` that gives a new FakeClient each time, or fails while `down` is true. */
  function fakeConnect() {
    const clients: FakeClient[] = []
    const state = { down: false }
    const connect = async () => {
      if (state.down) throw new Error('no connection')
      const client = new FakeClient()
      clients.push(client)
      return client
    }
    return { clients, state, connect }
  }

  it('opens one client, sends one LISTEN for each channel, and ends the client at the last stop', async () => {
    const { clients, connect } = fakeConnect()
    const listener = pgListener(connect)
    const got: string[] = []
    const stopOne = await listener.listen('dovetail', p => got.push(`1:${p}`))
    const stopTwo = await listener.listen('dovetail', p => got.push(`2:${p}`))
    const stopOther = await listener.listen('other', p => got.push(`o:${p}`))
    const [client] = clients
    client?.notify('dovetail', 'a')
    client?.notify('other', 'b')
    client?.notify('unknown', 'c')
    await stopOne()
    client?.notify('dovetail', 'd')
    await stopTwo()
    client?.notify('dovetail', 'e')
    expect(got).toEqual(['1:a', '2:a', 'o:b', '2:d'])
    await stopOther()
    expect(clients).toHaveLength(1)
    expect(client?.queries).toEqual(['listen dovetail', 'listen other', 'unlisten dovetail'])
    expect(client?.ended).toBe(true)
  })

  it('connects again after a drop, and sends each LISTEN again', async () => {
    const { clients, state, connect } = fakeConnect()
    const errors: unknown[] = []
    const listener = pgListener(connect, { retryMs: 5, onError: error => errors.push(error) })
    const got: string[] = []
    const stop = await listener.listen('dovetail', p => got.push(p))
    state.down = true
    clients[0]?.events.emit('error', new Error('the connection dropped'))
    expect(clients[0]?.ended).toBe(true)
    clients[0]?.notify('dovetail', 'from the old client')
    await new Promise(resolve => setTimeout(resolve, 20))
    state.down = false
    await expect.poll(() => clients.length).toBe(2)
    await expect.poll(() => clients[1]?.queries).toEqual(['listen dovetail'])
    clients[1]?.notify('dovetail', 'after')
    expect(got).toEqual(['after'])
    expect(errors[0]).toEqual(new Error('the connection dropped'))
    expect(errors.slice(1).every(e => String(e).includes('no connection'))).toBe(true)
    // An end with no error is a drop too.
    clients[1]?.events.emit('end')
    await expect.poll(() => clients.length).toBe(3)
    await stop()
    expect(clients[2]?.ended).toBe(true)
  })

  it('refuses a channel that is not a lower-case SQL name, with no connection', async () => {
    const { clients, connect } = fakeConnect()
    await expect(pgListener(connect).listen('x; drop table y', () => {})).rejects.toThrow(
      /lower-case SQL name/,
    )
    expect(clients).toEqual([])
  })

  it('gives the error of a failed first connection to each LISTEN of the channel', async () => {
    const { clients, state, connect } = fakeConnect()
    state.down = true
    const listener = pgListener(connect)
    const got: string[] = []
    const both = await Promise.allSettled([
      listener.listen('dovetail', p => got.push(`1:${p}`)),
      listener.listen('dovetail', p => got.push(`2:${p}`)),
    ])
    expect(both.map(result => result.status)).toEqual(['rejected', 'rejected'])
    state.down = false
    await listener.listen('dovetail', p => got.push(`3:${p}`))
    clients[0]?.notify('dovetail', 'a')
    expect(got).toEqual(['3:a'])
  })

  it('gives the error of a failed first connection to the LISTEN', async () => {
    const { state, connect } = fakeConnect()
    state.down = true
    await expect(pgListener(connect).listen('dovetail', () => {})).rejects.toThrow('no connection')
  })
})
