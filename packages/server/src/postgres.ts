// Postgres for the server (ADR 0028): a DocPersistence, a NotificationStore and a ServerBus on
// LISTEN/NOTIFY. With them, more than one server process (or a Vercel Function with more than one
// instance) can serve one app. The entry has no runtime dependency: it takes a pool of `pg`, of
// `@neondatabase/serverless` or of PGlite. `migrate` makes the tables.
import { fromBase64, toBase64 } from '@dovetail-ts/protocol'
import type { NotificationResource } from '@dovetail-ts/protocol'
import type { BusMessage, ServerBus } from './bus'
import { TooLargeError } from './stores'
import type {
  DocPersistence,
  NotificationChanges,
  NotificationPage,
  NotificationQuery,
  NotificationStore,
} from './stores'

/** A row of the result of a query. */
export type PgRow = Record<string, unknown>

/** A Postgres pool or client: a `pg.Pool`, a `Pool` of `@neondatabase/serverless`, or PGlite. */
export interface PgQueryable {
  query<R extends PgRow = PgRow>(text: string, params?: unknown[]): Promise<{ rows: R[] }>
}

/** LISTEN on a channel. PGlite has this method. For `pg`, use `pgListener`. */
export interface PgListener {
  /** Calls `callback` with the payload of each NOTIFY on the channel. Gives the UNLISTEN. */
  listen(channel: string, callback: (payload: string) => void): Promise<() => Promise<void>>
}

/** A notification of a `pg.Client`. */
export interface PgNotification {
  channel: string
  payload?: string | undefined
}

/** The parts of a `pg.Client` (or a `Client` of `@neondatabase/serverless`) for `pgListener`. */
export interface PgNotifyingClient {
  query(text: string): Promise<unknown>
  on(event: 'notification', listener: (message: PgNotification) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'end', listener: () => void): unknown
  end(): Promise<void>
}

export interface PgListenerOptions {
  /** The time in ms before a new connection, after a connection drops. Default 1000. */
  retryMs?: number
  /** Gets each error of the connection. Default: `console.error`. */
  onError?(error: unknown): void
}

/** A channel is a lower-case SQL name, so it goes in a statement with no quotes. */
function channelName(channel: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(channel))
    throw new Error('dovetail: a channel must be a lower-case SQL name of 63 characters or less.')
  return channel
}

/**
 * A PgListener on one client of its own. `connect` gives a new client with a connection, for
 * example `async () => { const client = new pg.Client(url); await client.connect(); return client }`.
 * Do not take the client from a pool, and do not use a pooler in transaction mode (as the pooled
 * URL of Neon): a LISTEN stays on its connection. The listener opens the client at the first
 * LISTEN, and ends it at the last UNLISTEN. When the connection drops, it connects again after
 * `retryMs` and sends each LISTEN again. A NOTIFY in the gap is lost.
 */
export function pgListener(
  connect: () => Promise<PgNotifyingClient>,
  options: PgListenerOptions = {},
): PgListener {
  const retryMs = options.retryMs ?? 1000
  const onError = options.onError ?? ((error: unknown) => console.error(error))
  const callbacks = new Map<string, Set<(payload: string) => void>>()
  /** The first LISTEN of each channel. The other callbacks of the channel wait for it too. */
  const listens = new Map<string, Promise<unknown>>()
  /** The client, while it has a connection. A promise, so two LISTENs open one client. */
  let current: Promise<PgNotifyingClient> | null = null
  let retry: ReturnType<typeof setTimeout> | null = null

  const retryLater = () => {
    if (retry || callbacks.size === 0) return
    retry = setTimeout(() => {
      retry = null
      void open()
        .then(client =>
          Promise.all([...callbacks.keys()].map(name => client.query(`listen ${name}`))),
        )
        .catch(error => {
          onError(error)
          retryLater()
        })
    }, retryMs)
    // A retry must not keep a Node process alive.
    ;(retry as { unref?: () => void }).unref?.()
  }

  /** The current client, or a new one. */
  const open = (): Promise<PgNotifyingClient> => {
    if (current) return current
    const opened: Promise<PgNotifyingClient> = connect().then(client => {
      const lost = (error?: unknown) => {
        if (current !== opened) return
        current = null
        if (error !== undefined) onError(error)
        void client.end().catch(() => {})
        retryLater()
      }
      client.on('notification', message => {
        if (current !== opened) return
        for (const callback of [...(callbacks.get(message.channel) ?? [])])
          callback(message.payload ?? '')
      })
      client.on('error', error => lost(error))
      client.on('end', () => lost())
      return client
    })
    current = opened
    opened.catch(() => {
      if (current === opened) current = null
    })
    return opened
  }

  /** Ends the client when no channel has a callback. */
  const stop = async () => {
    if (retry) clearTimeout(retry)
    retry = null
    const last = current
    current = null
    const client = await last?.catch(() => null)
    await client?.end()
  }

  /** The first LISTEN of a channel. When it fails, the channel loses its callbacks. */
  const first = async (name: string) => {
    try {
      const client = await open()
      await client.query(`listen ${name}`)
    } catch (error) {
      callbacks.delete(name)
      if (callbacks.size === 0) await stop()
      throw error
    }
  }

  return {
    async listen(channel, callback) {
      const name = channelName(channel)
      const own = (payload: string) => callback(payload)
      let mine = callbacks.get(name)
      if (mine) mine.add(own)
      else {
        callbacks.set(name, (mine = new Set([own])))
        listens.set(name, first(name))
      }
      await listens.get(name)
      return async () => {
        if (!mine.delete(own) || mine.size > 0) return
        callbacks.delete(name)
        if (callbacks.size === 0) return stop()
        const client = await current?.catch(() => null)
        await client?.query(`unlisten ${name}`)
      }
    },
  }
}

/**
 * The tables of the Postgres stores and of the bus. `migrate` makes them. A host with its own
 * migrations can run this SQL.
 */
export const POSTGRES_SCHEMA = `
create table if not exists dovetail_docs (
  room text not null,
  doc text not null,
  bytes bigint not null,
  primary key (room, doc)
);
create table if not exists dovetail_doc_updates (
  id bigint generated always as identity primary key,
  room text not null,
  doc text not null,
  body text not null
);
create index if not exists dovetail_doc_updates_doc on dovetail_doc_updates (room, doc, id);
create table if not exists dovetail_notifications (
  seq bigint generated always as identity primary key,
  user_id text not null,
  id text not null,
  resource jsonb not null,
  unique (user_id, id)
);
create index if not exists dovetail_notifications_user on dovetail_notifications (user_id, seq);
create table if not exists dovetail_bus (
  id bigint generated always as identity primary key,
  body text not null,
  created_at timestamptz not null default now()
);
create index if not exists dovetail_bus_created on dovetail_bus (created_at);
`

/** The key of the advisory lock of `migrate`. */
const MIGRATE_LOCK = 4_207_114_810

/**
 * Makes the tables of POSTGRES_SCHEMA when they are not there. Each instance can call it at its
 * start: an advisory lock keeps two calls apart.
 */
export async function migrate(db: PgQueryable): Promise<void> {
  // One statement, so the lock and the tables are in one transaction, also on a pool.
  await db.query(
    `do $$ begin perform pg_advisory_xact_lock(${MIGRATE_LOCK}); ${POSTGRES_SCHEMA} end $$`,
  )
}

// One statement: the row of the document keeps the size, and its lock puts the appends of one
// document in order. With no row back, the update is over the limit.
const APPEND = `
with grown as (
  insert into dovetail_docs as d (room, doc, bytes)
  select $1::text, $2::text, $3::bigint where $3::bigint <= $4::bigint
  on conflict (room, doc) do update set bytes = d.bytes + excluded.bytes
  where d.bytes + excluded.bytes <= $4::bigint
  returning room, doc
)
insert into dovetail_doc_updates (room, doc, body)
select room, doc, $5::text from grown
returning id`

// One statement, because a pool has no transaction (ADR 0029). It locks the loaded rows, and
// changes them only when each one is still there: thus a second compaction changes nothing. A
// later append has a row that is not in $3, so it stays. The size loses the old rows, and gets
// the merged update.
const COMPACT = `
with old as (
  select id, length(body)::bigint as n from dovetail_doc_updates
  where room = $1 and doc = $2 and id = any($3::bigint[])
  for update
), ok as (
  select (select count(*) from old) = cardinality($3::bigint[]) as ok
), gone as (
  delete from dovetail_doc_updates u using old, ok
  where ok.ok and u.id = old.id and old.id <> $4::bigint
  returning old.n
), kept as (
  update dovetail_doc_updates u set body = $5::text from old, ok
  where ok.ok and u.id = old.id and old.id = $4::bigint
  returning old.n
)
update dovetail_docs d
set bytes = d.bytes - (select coalesce(sum(n), 0) from gone) - (select coalesce(sum(n), 0) from kept)
  + length($5::text)
from ok
where ok.ok and d.room = $1 and d.doc = $2
returning d.bytes`

/**
 * A DocPersistence in Postgres. `maxDocBytes` (default 16 MiB of base64) limits each document, as
 * in the memory store.
 */
export class PostgresDocPersistence implements DocPersistence {
  readonly maxDocBytes: number
  readonly #db: PgQueryable

  constructor(db: PgQueryable, options: { maxDocBytes?: number } = {}) {
    this.#db = db
    this.maxDocBytes = options.maxDocBytes ?? 16 * 1024 * 1024
  }

  async append(room: string, doc: string, update: string): Promise<void> {
    const { rows } = await this.#db.query(APPEND, [
      room,
      doc,
      update.length,
      this.maxDocBytes,
      update,
    ])
    if (rows.length === 0)
      throw new TooLargeError(`The document is larger than ${this.maxDocBytes} bytes.`)
  }

  async load(room: string, doc: string): Promise<string[]> {
    const { rows } = await this.#db.query<{ body: string }>(
      'select body from dovetail_doc_updates where room = $1 and doc = $2 order by id',
      [room, doc],
    )
    return rows.map(row => row.body)
  }

  async compact(
    room: string,
    doc: string,
    merge: (updates: Uint8Array[]) => Uint8Array,
  ): Promise<boolean> {
    const { rows } = await this.#db.query<{ id: string | number; body: string }>(
      'select id, body from dovetail_doc_updates where room = $1 and doc = $2 order by id',
      [room, doc],
    )
    const last = rows.at(-1)
    if (!last || rows.length < 2) return false
    const merged = toBase64(merge(rows.map(row => fromBase64(row.body))))
    const ids = rows.map(row => String(row.id))
    const done = await this.#db.query(COMPACT, [room, doc, ids, String(last.id), merged])
    return done.rows.length > 0
  }
}

/** The SQL of each filter of `list`. An empty time counts as no time, as in the memory store. */
const NOT_ARCHIVED = `coalesce(resource #>> '{attributes,archivedAt}', '') = ''`
const FILTERS = {
  all: NOT_ARCHIVED,
  unread: `${NOT_ARCHIVED} and coalesce(resource #>> '{attributes,readAt}', '') = ''`,
  archived: `coalesce(resource #>> '{attributes,archivedAt}', '') <> ''`,
}

/** A NotificationStore in Postgres. Each notification is one row, with its resource in JSON. */
export class PostgresNotificationStore implements NotificationStore {
  readonly #db: PgQueryable

  constructor(db: PgQueryable) {
    this.#db = db
  }

  async add(userId: string, notification: NotificationResource): Promise<void> {
    await this.#db.query(
      'insert into dovetail_notifications (user_id, id, resource) values ($1, $2, $3::jsonb)',
      [userId, notification.id, JSON.stringify(notification)],
    )
  }

  async get(userId: string, id: string): Promise<NotificationResource | null> {
    const { rows } = await this.#db.query<{ resource: NotificationResource }>(
      'select resource from dovetail_notifications where user_id = $1 and id = $2',
      [userId, id],
    )
    return rows[0]?.resource ?? null
  }

  async list(userId: string, query: NotificationQuery): Promise<NotificationPage> {
    const asked = Math.trunc(query.limit ?? 20)
    const limit = Number.isFinite(asked) ? Math.min(Math.max(asked, 1), 100) : 20
    const filter = FILTERS[query.filter ?? 'all']
    // One more row than the page tells if an older page is there.
    const { rows } = await this.#db.query<{ resource: NotificationResource }>(
      `select resource from dovetail_notifications
       where user_id = $1 and ${filter}
         and ($2::text is null or seq < (
           select seq from dovetail_notifications where user_id = $1 and id = $2::text))
       order by seq desc
       limit $3::int`,
      [userId, query.before ?? null, limit + 1],
    )
    const data = rows.slice(0, limit).map(row => row.resource)
    return { data, next: rows.length > limit ? (data.at(-1)?.id ?? null) : null }
  }

  async update(
    userId: string,
    id: string,
    changes: NotificationChanges,
  ): Promise<NotificationResource | null> {
    const { rows } = await this.#db.query<{ resource: NotificationResource }>(
      `update dovetail_notifications
       set resource = jsonb_set(resource, '{attributes}', (resource -> 'attributes') || $3::jsonb)
       where user_id = $1 and id = $2
       returning resource`,
      [userId, id, JSON.stringify(changes)],
    )
    return rows[0]?.resource ?? null
  }

  async markAllRead(userId: string, at: string): Promise<NotificationResource[]> {
    const { rows } = await this.#db.query<{ resource: NotificationResource }>(
      `with changed as (
         update dovetail_notifications
         set resource = jsonb_set(resource, '{attributes,readAt}', to_jsonb($2::text))
         where user_id = $1 and ${FILTERS.unread}
         returning seq, resource
       )
       select resource from changed order by seq`,
      [userId, at],
    )
    return rows.map(row => row.resource)
  }

  async unreadCount(userId: string): Promise<number> {
    const { rows } = await this.#db.query<{ count: number }>(
      `select count(*)::int as count from dovetail_notifications
       where user_id = $1 and ${FILTERS.unread}`,
      [userId],
    )
    return Number(rows[0]?.count ?? 0)
  }
}

export interface PostgresServerBusOptions {
  db: PgQueryable
  /** The LISTEN of the bus: PGlite, or `pgListener(connect)`. */
  listener: PgListener
  /** A lower-case SQL name. Default `dovetail`. */
  channel?: string
  /** The bytes of a message in one NOTIFY. Postgres takes less than 8000. Default 7000. */
  maxPayload?: number
  /** Gets each error of a message from the bus. Default: `console.error`. */
  onError?(error: unknown): void
}

/** The start of a payload that is the id of a row of `dovetail_bus`. A message starts with `{`. */
const REF = '#'

/** The bytes of a text in UTF-8. */
const bytesOf = (text: string) => new TextEncoder().encode(text).length

/**
 * A ServerBus on Postgres LISTEN/NOTIFY. A message goes to each server on the channel, in the
 * order of the commits. A message over `maxPayload` goes into the table `dovetail_bus`, and the
 * NOTIFY has its id. Each such insert deletes the rows that are older than one hour. A NOTIFY
 * with no listener is lost: the bus is for live changes only.
 */
export class PostgresServerBus implements ServerBus {
  readonly #db: PgQueryable
  readonly #channel: string
  readonly #max: number
  readonly #onError: (error: unknown) => void
  readonly #listeners = new Set<(message: BusMessage) => void>()
  /** The sends, one at a time, so the messages of this server keep their order. */
  #sends: Promise<void> = Promise.resolve()
  /** The payloads that came, one at a time, so a message from the table keeps its place. */
  #inbox: Promise<void> = Promise.resolve()
  #unlisten: (() => Promise<void>) | null = null

  private constructor(options: PostgresServerBusOptions) {
    this.#db = options.db
    this.#channel = channelName(options.channel ?? 'dovetail')
    this.#max = options.maxPayload ?? 7000
    this.#onError = options.onError ?? (error => console.error(error))
  }

  /** A bus that listens on its channel. Give it to `createDovetailServer` as `bus`. */
  static async open(options: PostgresServerBusOptions): Promise<PostgresServerBus> {
    const bus = new PostgresServerBus(options)
    bus.#unlisten = await options.listener.listen(bus.#channel, payload => bus.#receive(payload))
    return bus
  }

  publish(message: BusMessage): Promise<void> {
    const send = this.#sends.then(async () => {
      let payload = JSON.stringify(message)
      if (bytesOf(payload) > this.#max) {
        const { rows } = await this.#db.query<{ id: string | number }>(
          `with purged as (
             delete from dovetail_bus where created_at < now() - interval '1 hour'
           )
           insert into dovetail_bus (body) values ($1::text) returning id`,
          [payload],
        )
        payload = `${REF}${rows[0]?.id}`
      }
      await this.#db.query('select pg_notify($1, $2)', [this.#channel, payload])
    })
    this.#sends = send.catch(() => {})
    return send
  }

  subscribe(listener: (message: BusMessage) => void): () => void {
    const own = (message: BusMessage) => listener(message)
    this.#listeners.add(own)
    return () => void this.#listeners.delete(own)
  }

  /** Stops the LISTEN, after the messages that came before. */
  async close(): Promise<void> {
    this.#listeners.clear()
    const unlisten = this.#unlisten
    this.#unlisten = null
    await unlisten?.()
    await this.#inbox
  }

  #receive(payload: string): void {
    this.#inbox = this.#inbox
      .then(async () => {
        let text: string | undefined = payload
        if (payload.startsWith(REF)) {
          const { rows } = await this.#db.query<{ body: string }>(
            'select body from dovetail_bus where id = $1::bigint',
            [payload.slice(REF.length)],
          )
          text = rows[0]?.body
          if (text === undefined) throw new Error(`dovetail: the bus has no message ${payload}.`)
        }
        const message = JSON.parse(text) as BusMessage
        for (const listener of [...this.#listeners]) {
          try {
            listener(message)
          } catch (error) {
            this.#onError(error)
          }
        }
      })
      .catch(error => this.#onError(error))
  }
}
