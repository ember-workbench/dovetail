# Node server

`@dovetail-ts/server` is the Node server of Dovetail: rooms, relay, presence, the store feed,
notifications and the auth hooks. It is on Hono and `ws`. It passes the
[conformance suite](conformance.md) over WebSocket and SSE.

## Start a server

```ts
import { createDovetailServer, listen } from '@dovetail-ts/server'

const server = createDovetailServer({
  authenticate, // Read Auth hooks: null for a blank token, and a digest in constant time.
  authorize: async (user, room, action) => (await canAccess(user, room, action)) === true,
  handleWrite: async ({ user, room, op }) => {
    const document = await save(user, op)
    return document
      ? { ok: true, document }
      : { ok: false, status: 422, errors: [{ title: 'Invalid' }] }
  },
})
const { url, close } = await listen(server, { port: 3000, path: '/dovetail' })
```

`listen(server, { port, hostname, path })` serves the routes on Node with `ws`, and gives
`{ port, url, close() }`. Read [Auth hooks](../features/auth-hooks.md) for `authenticate`, and
[Security](security.md) before you go to production.

## The hooks

`createDovetailServer(options)` gives a `DovetailServer`. Its options are the hooks and the
stores:

| Option               | Default             | What it does                                                                                                                                                               |
| -------------------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `authenticate`       | none (user null)    | `(token) => user \| null`. Null refuses the `hello`.                                                                                                                       |
| `allowAnonymous`     | false               | Gives a missing or blank token to `authenticate` as `undefined`. Without it, the server refuses such a token before the hook.                                              |
| `authorize`          | allow               | `(user, room, action) => boolean`. Only `true` allows. Called for each join, and with `write` for each write, doc update and doc sync step 2.                              |
| `authorizeAwareness` | set `state.user.id` | `(user, room, state) => state \| false`. Gives the state to relay, or false to refuse it (`forbidden`). Without it, the server sets `state.user.id` to the id of the user. |
| `onWarning`          | `console.warn`      | Gets each warning, as the one for `authenticate` with no `authorize`.                                                                                                      |
| `handleWrite`        | ack, feed the op    | `({ user, session, id, room, op }) => WriteResult`. `id` is the write id, so a host can skip a resend.                                                                     |
| `docs`               | memory              | A `DocPersistence`: the doc updates of each document, as base64.                                                                                                           |
| `mergeUpdates`       | none                | Merges doc updates (as `Y.mergeUpdates`), so a sync sends one step 2. When it throws, the sync sends each update.                                                          |
| `validateUpdate`     | none                | `(update, { user, session, room, doc }) => boolean`. False refuses a doc update with `invalid-message`.                                                                    |
| `notifications`      | memory              | A `NotificationStore`.                                                                                                                                                     |
| `limits`             | protocol defaults   | The limits of `parseMessage` and of the server. Read [Limits](#limits).                                                                                                    |
| `awarenessTimeout`   | 30000 ms            | The time after which an awareness state with no update goes.                                                                                                               |
| `clock`              | the system clock    | `now`, `setTimeout`, `clearTimeout`. A `FakeClock` fits.                                                                                                                   |
| `onError`            | none                | Gets each exception of a hook. The client gets a safe `internal` error.                                                                                                    |
| `onSessionEnd`       | none                | `(session) => void`, once when a connection closes. Read below.                                                                                                            |
| `signals`            | none (version 1)    | `true`, or `(user, room) => boolean`. Turns on the `signal` frame of calls (protocol version 2). Read [Calls](../features/calls.md).                                       |
| `iceServers`         | none                | `(user) => IceServer[]`. The STUN and TURN servers for calls, in the `welcome` of a version 2 client. `turnCredentials` makes TURN credentials.                            |

### Limits

`limits` takes these fields. Each one has a safe default.

| Limit                  | Default | What it limits                                                                                                  |
| ---------------------- | ------- | --------------------------------------------------------------------------------------------------------------- |
| `maxMessageBytes`      | 1 MiB   | The size of a frame (`parseMessage`).                                                                           |
| `maxNameLength`        | 256     | A room, a doc name, an id or a cursor (`parseMessage`).                                                         |
| `maxOps`               | 1000    | The ops of one feed message (`parseMessage`).                                                                   |
| `maxDepth`             | 32      | The nesting of JSON (`parseMessage`).                                                                           |
| `maxRooms`             | 100     | The rooms that one connection can join.                                                                         |
| `feedHistory`          | 1000    | The feed ops that each room keeps for a join with `since`.                                                      |
| `feedHistoryBytes`     | 1 MiB   | The size (JSON) of the feed ops that each room keeps.                                                           |
| `roomIdleMs`           | 600000  | The time after which the server forgets a room with no members, and its feed history.                           |
| `maxConnections`       | 10000   | The open connections. A new WebSocket closes with 1013; a new SSE stream gets 503.                              |
| `maxQueue`             | 1000    | The frames of one connection that wait. Over it, a frame gets `rate-limited`.                                   |
| `maxMessagesPerSecond` | 200     | The frames per second of one connection. Over it, a frame gets `rate-limited`.                                  |
| `helloTimeoutMs`       | 10000   | The time for the `hello` of a new connection. Then it closes with 1008.                                         |
| `pingMs`               | 30000   | The time between two WebSocket pings. A socket with no pong in that time ends.                                  |
| `maxBufferedBytes`     | 4 MiB   | The bytes that wait to go to a client (WebSocket buffer, SSE stream). Over it, the connection closes with 1013. |
| `maxSignalBytes`       | 16384   | The size (JSON) of the `data` of one signal. Over it, the signal gets `too-large`.                              |
| `maxSignalsPerSecond`  | 20      | The signals per second of one connection. Over it, a signal gets `rate-limited`.                                |
| `signalBurst`          | 60      | The signals that one connection can send at once, before `maxSignalsPerSecond` applies.                         |

`dovetailRoutes` checks the size of each WebSocket frame, also when you mount it with your own
`ws` server: a frame over `maxMessageBytes` closes the socket with 1009. Give your `ws` server
`maxPayload: maxMessageBytes` too, so that it does not read a large frame into memory.

When the history of a room does not have each op after the `since` of a join (the cursor is
older, the room was forgotten, or the server restarted), the `ack` has `reset: true` and no feed
follows. Read [The store feed](../features/store-feed.md). The first cursor of a room comes from
the clock, so a cursor of an earlier process never matches a new op.

The memory stores (`MemoryDocPersistence`, `MemoryNotificationStore`) are for development and
tests only. `MemoryDocPersistence({ maxDocBytes })` refuses an update that makes a document larger
than `maxDocBytes` (default 16 MiB of base64) with a `too-large` error.

### authorizeAwareness

With the hook, the server relays the state that the hook gives, so set the id in the hook. The
name, the color and the avatar are client data (read [Security](security.md)):

```ts
const server = createDovetailServer<User>({
  authorizeAwareness: (user, room, state) => {
    if (!user) return false
    return { ...state, user: { id: user.id, name: user.name, color: user.color } }
  },
})
```

The hook gets each `awareness` message with a state. False refuses it with `forbidden`. A
`state: null` (the client leaves) does not go to the hook.

Each hook can return a promise. The type parameter of `createDovetailServer<User>` is the type of
your user.

### onSessionEnd

`onSessionEnd` gets `{ id, user, rooms }` one time, when a connection closes. `id` is the session
id of the `welcome`, and `rooms` are the rooms that the session joined. Use it to free the data
that your app keeps for a session.

```ts
const server = createDovetailServer({
  onSessionEnd: ({ id, user, rooms }) => sessions.forget(id, user, rooms),
})
```

- The hook runs after the frames of the session that are still in work, so no write of the
  session comes after it.
- An exception of the hook goes to `onError`.
- `latticeServerBridge` gives an `onSessionEnd` hook. Read [Lattice](../integrations/lattice.md).

### handleWrite

`handleWrite` gives a `WriteResult`:

- `{ ok: true }`: the server acks the write, and feeds the op to the other members of the room.
- `{ ok: true, document }`: the server acks the write with the document, and feeds the document.
  The writer rebases its local changes on it.
- `{ ok: false, status, errors }`: the server rejects the write with a 4xx status and JSON:API
  errors. The client rolls the change back, and the write goes to the dead letters.

`id` is the id of the write. The offline queue sends a write again with the same id after a
reconnect, when it did not get the `ack`. Keep the ids that you applied, and skip a resend:

```ts
const applied = new Set<string>() // In a real app: a table with a unique key.

const server = createDovetailServer({
  async handleWrite({ id, op }) {
    if (applied.has(id)) return { ok: true } // A resend: the change is in the database.
    const document = await save(op)
    applied.add(id)
    return { ok: true, document }
  },
})
```

## Push changes from your code

| Method                        | What it does                                                                                                                                                                                              |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accept(transport)`           | Serves one connection: a `ServerTransport` (a `TextSocket`, or the server end of a `FakeHub`).                                                                                                            |
| `publish(room, document)`     | Sends a JSON:API document to the store feed of a room. Gives the cursor.                                                                                                                                  |
| `remove(room, ref)`           | Sends the delete of one record. Gives the cursor.                                                                                                                                                         |
| `notify(userId, payload)`     | Makes, stores and sends a notification. `payload`: `verb`, `actor`, `target`, and an optional `id` and `attributes`.                                                                                      |
| `markRead(userId, id)`        | Sets `readAt`, and feeds the change to the per-user room.                                                                                                                                                 |
| `archive(userId, id)`         | Sets `archivedAt`, and feeds the change.                                                                                                                                                                  |
| `markAllRead(userId)`         | Marks each unread notification as read. Gives the count.                                                                                                                                                  |
| `authenticate(token)`         | The user of a token, with the hook. Null on a refusal or an error.                                                                                                                                        |
| `reauthorize({ room, user })` | Asks again for the `join` right of the sessions in a room, of a user, or of a user in a room, and removes the sessions with no right. Call it when you take a right away. Gives the count of this server. |
| `notifications`               | The `NotificationStore`.                                                                                                                                                                                  |
| `close()`                     | Closes each connection.                                                                                                                                                                                   |

```ts
server.publish('note:1', { data: { type: 'note', id: '1', attributes: { title: 'Plan' } } })
server.remove('note:1', { type: 'note', id: '2' })
await server.notify('u2', {
  verb: 'commented',
  actor: { type: 'user', id: 'u1' },
  target: { type: 'note', id: '1' },
})
```

Call `publish` when a record changes outside Dovetail, for example in a job or in another API.

## Change a document from your code

A job or a webhook can change a CRDT document with a server origin. The server stores the update
and sends it to each member of the room and to the other servers. The `origin` of the
`doc-update` message is `server` (`SERVER_ORIGIN`).

| Method                                 | What it does                                                                                          |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `changeDoc(room, doc, engine, change)` | Loads the stored updates, runs `change` on the document, and stores the update. False when no change. |
| `writeDoc(room, doc, update)`          | Stores an update that you made, and relays it.                                                        |

```ts
import { yjsEngine } from '@dovetail-ts/crdt-yjs'

await server.changeDoc('team:web', 'body', yjsEngine(), doc => {
  doc.map('issues').set('KLN-12', { title: 'Fix the sync', status: 'done' })
})
```

The server does not call `validateUpdate` for these updates, because your code made them. A
client update that comes during the change merges with it, as each CRDT update does. On a
second server, call `changeDoc` again: each update is a full CRDT change, so two servers do not
conflict.

## Persistence

The default stores keep their data in memory, and it goes when the process stops. For a real
app, give your own stores:

- `DocPersistence`: `append(room, doc, update)` and `load(room, doc)`. The updates are base64
  strings, in the order of `append`. The server does not read them.
- `NotificationStore`: `add`, `get`, `list`, `update`, `markAllRead` and `unreadCount`, for each
  user.
- `DocPersistence.compact(room, doc, merge)` (optional): replaces the stored updates of a
  document with one merged update, and frees their size. Call it from a job of your app, for
  example each day.

For Postgres, use the stores of `@dovetail-ts/server/postgres`. Read
[Postgres and Vercel](#postgres-and-vercel).

The server answers a `doc-sync` step 1 with one step 2 for each stored update, in order. With
`mergeUpdates`, it sends one merged update. When `mergeUpdates` throws, the error goes to
`onError` and the server sends the stored updates one by one.

`validateUpdate` checks the bytes of each update before the server stores and relays it. With
Yjs:

```ts
import * as Y from 'yjs'

const server = createDovetailServer({
  mergeUpdates: updates => Y.mergeUpdates(updates),
  validateUpdate: update => {
    try {
      Y.applyUpdate(new Y.Doc(), update)
      return true
    } catch {
      return false
    }
  },
})
```

## More than one server

A server keeps each room in memory: the members, the feed log and the awareness states. When
your app runs more than one server process, give each server a `bus`, and the same `docs` and
`notifications` stores. The bus carries the feed ops, the doc updates and the awareness states
of each room to the other servers. With `signals`, it also carries each signal to a session on
another server (read [Calls](../features/calls.md)).

A `ServerBus` has two methods: `publish(message)` and `subscribe(listener)`. On Redis pub/sub:

```ts
import type { BusMessage, ServerBus } from '@dovetail-ts/server'

const bus: ServerBus = {
  publish: message => redis.publish('dovetail', JSON.stringify(message)),
  subscribe: listener => {
    const on = (_channel: string, text: string) => listener(JSON.parse(text) as BusMessage)
    subscriber.on('message', on)
    void subscriber.subscribe('dovetail')
    return () => void subscriber.off('message', on)
  },
}

const server = createDovetailServer({ bus, docs, notifications })
```

The rules of the bus:

- The bus must give the messages of one server in their order. It can give a message back to its
  sender: each server has an `id`, and it skips its own messages.
- An error of `publish` goes to `onError`. The members on the same server get the change.
- A server adds the feed ops of another server only to a room that it has.
- A server removes the awareness state of a client of another server after `awarenessTimeout`
  with no update. Thus a server that stops does not leave its states.
- `reauthorize` sends a `reauthorize` message, and each server checks its own sessions. It rejects
  when `publish` fails. An older server sends the message to `onError` and does no check, so update
  all the servers first.
- `close()` stops the listener of the bus.

What changes with a bus:

- Each cursor has the id of the server: `c<seq>.<id>`. A client that connects again to another
  server gets `reset: true` at the join, and loads the room again with its `reload` hook. Keep
  that hook fast.
- Two servers can apply the ops of two servers in a different order. When two servers change one
  record at the same time, their members can keep a different version until the next change of
  the record or a reload. The doc updates do not have this problem: a CRDT update gives the same
  result in each order.
- The bus must carry a doc update of `maxMessageBytes` and a feed message of `maxOps` ops.
  Postgres NOTIFY takes 8000 bytes or less: keep a large message in a table, and send its key.
- The SSE routes keep each stream in the memory of its server. Each `POST /sse` sends its frame
  on the bus, and the server of the stream gives it to the session. Thus a POST can go to any
  server, also with no sticky sessions.

For tests, `MemoryServerBus` connects two servers in one process:

```ts
import { MemoryServerBus, createDovetailServer } from '@dovetail-ts/server'

const bus = new MemoryServerBus()
const a = createDovetailServer({ bus, docs, notifications })
const b = createDovetailServer({ bus, docs, notifications })
```

## Postgres and Vercel

`@dovetail-ts/server/postgres` has the stores and the bus on Postgres: `PostgresDocPersistence`,
`PostgresNotificationStore` and `PostgresServerBus`. They pass the same tests as the memory
stores. The entry has no runtime dependency. Give it a `pg.Pool`, a `Pool` of
`@neondatabase/serverless`, or PGlite:

```ts
import pg from 'pg'
import { createDovetailServer, nodeServer } from '@dovetail-ts/server'
import {
  PostgresDocPersistence,
  PostgresNotificationStore,
  PostgresServerBus,
  migrate,
  pgListener,
} from '@dovetail-ts/server/postgres'

const db = new pg.Pool({ connectionString: process.env.DATABASE_URL })
await migrate(db)
const listener = pgListener(async () => {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL_UNPOOLED })
  await client.connect()
  return client
})
const server = createDovetailServer({
  authenticate,
  docs: new PostgresDocPersistence(db),
  notifications: new PostgresNotificationStore(db),
  bus: await PostgresServerBus.open({ db, listener }),
})
export default nodeServer(server, { path: '/dovetail' })
```

- `migrate(db)` makes the tables, and each instance can call it at its start. A host with its own
  migrations can run the SQL of `POSTGRES_SCHEMA`.
- Each query is one statement, so the stores work through a pooler in transaction mode, as the
  pooled URL of Neon or the Supabase pooler on port 6543.
- The LISTEN of the bus stays on its connection. Give `pgListener` the direct URL, not the pooled
  URL.
- A Vercel Function exports `nodeServer(server, { path })`. A WebSocket on Vercel closes at
  `maxDuration`. The client connects again, and loads its rooms.

The updates of a document stay until a compaction. Compact each document from a job, with the
merge of your engine:

```ts
import * as Y from 'yjs'

const docs = new PostgresDocPersistence(db)
const { rows } = await db.query<{ room: string; doc: string }>(
  'select room, doc from dovetail_docs',
)
for (const { room, doc } of rows) await docs.compact(room, doc, Y.mergeUpdates)
```

`compact` is one statement. An append that comes during the compaction stays. When two instances
compact one document at the same time, only one changes it.

## The HTTP routes

`dovetailRoutes(server)` gives a Hono app. Mount it in your own Hono app to add your own routes:

| Route                          | What it does                                                                                                                                                                                                                   |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /ws`                      | The WebSocket endpoint. It needs the `ws` server of `listen` or of your `serve` call.                                                                                                                                          |
| `GET /sse`                     | The SSE stream. Its first event is `open` with `{ connection }`.                                                                                                                                                               |
| `POST /sse`                    | One client frame, with the `Dovetail-Connection` header (the id of the `open` event) and the `Authorization` header of the stream. 202, or 404 (unknown id), 403 (other `Authorization`). The body limit is `maxMessageBytes`. |
| `GET /notifications`           | A page of the notifications of the user of `Authorization: Bearer <token>`.                                                                                                                                                    |
| `POST /notifications/read-all` | Marks each unread notification as read. The answer is `{ meta: { updated } }`.                                                                                                                                                 |

```ts
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { WebSocketServer } from 'ws'
import { dovetailRoutes } from '@dovetail-ts/server'

const app = new Hono().route('/dovetail', dovetailRoutes(server))
serve({
  fetch: app.fetch,
  port: 3000,
  websocket: {
    server: new WebSocketServer({ noServer: true, maxPayload: server.limits.maxMessageBytes }),
  },
})
```

The routes set no CORS headers. Serve the app and the server from one origin, or use a proxy.

## The server rules

- The server handles the messages of one connection one at a time, in order.
- A join gets its `ack` first. The server sends no presence state at a join.
- A relay (`doc-update`, `awareness`, the feed of a write) does not go back to its sender.
- After a `leave`, a disconnect or an awareness timeout, the other members get `awareness` with
  `state: null`, when that client sent an awareness state.
- The rules of the per-user room are in [Security](security.md#the-per-user-room-and-notifications).
- A `leave` of a room that the client did not join gets an `ack`.

## In a browser

`@dovetail-ts/server/browser` has no Node HTTP code and no `ws`. It exports
`createDovetailServer`, `DovetailServer`, the memory stores, and `inPageServer(options)`: a server
core and the client transports of the same page. Read [Test support](../testing/test-support.md).

## PartyKit

A PartyServer connection has `send(text)` and `close(code, reason)`, so a `TextSocket` can wrap
it, and `server.accept` serves it. The README of `@dovetail-ts/partykit` shows the party.
