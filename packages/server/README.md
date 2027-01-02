# @dovetail-ts/server

The Node server: rooms, relay, presence, the store feed, notifications and the auth hooks. On
Hono, ws and Socket.IO. It passes `@dovetail-ts/conformance` over WebSocket, SSE and Socket.IO.

Part of [Dovetail](https://ember-workbench.dev/dovetail/).

```ts
import { createDovetailServer, listen } from '@dovetail-ts/server'

const server = createDovetailServer({
  // Never look up a blank token. Compare a digest of the token in constant time; the guide
  // page "Auth hooks" has a full example. Give back { id } or null.
  authenticate: async token => (token ? users.findByTokenDigest(token) : null),
  // Only `true` allows the action. Action is 'join' or 'write'.
  authorize: async (user, room, action) => (await canAccess(user, room, action)) === true,
  handleWrite: async ({ user, room, op }) => {
    const document = await save(user, op)
    return document
      ? { ok: true, document }
      : { ok: false, status: 422, errors: [{ title: 'Invalid' }] }
  },
})
const { url, close } = await listen(server, { port: 3000, path: '/dovetail' })

server.publish('note:1', { data: { type: 'note', id: '1', attributes: { title: 'Plan' } } })
server.remove('note:1', { type: 'note', id: '2' })
await server.notify('u2', {
  verb: 'commented',
  actor: { type: 'user', id: 'u1' },
  target: { type: 'note', id: '1' },
})
```

## The server

`createDovetailServer(options)` gives a `DovetailServer`.

| Option               | Default             |                                                                                                                                                                            |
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
| `onSessionEnd`       | none                | Called once when a connection closes, with `{ id, user, rooms }`.                                                                                                          |
| `bus`                | none                | A `ServerBus` that carries the changes of the rooms to the other servers of the app. Read [More than one server](#more-than-one-server).                                   |
| `signals`            | off                 | `true`, or `(user, room) => boolean`. Turns on the `signal` frame (protocol version 2) for calls. Read [Signals](#signals).                                                |
| `iceServers`         | none                | `(user) => IceServer[]`. The STUN and TURN servers in the `welcome` of a session of version 2.                                                                             |

### Limits

`limits` takes these fields. Each one has a safe default.

| Limit                  | Default | What it limits                                                                                                    |
| ---------------------- | ------- | ----------------------------------------------------------------------------------------------------------------- |
| `maxMessageBytes`      | 1 MiB   | The size of a frame (`parseMessage`).                                                                             |
| `maxNameLength`        | 256     | A room, a doc name, an id or a cursor (`parseMessage`).                                                           |
| `maxOps`               | 1000    | The ops of one feed message (`parseMessage`).                                                                     |
| `maxDepth`             | 32      | The nesting of JSON (`parseMessage`).                                                                             |
| `maxRooms`             | 100     | The rooms that one connection can join.                                                                           |
| `feedHistory`          | 1000    | The feed ops that each room keeps for a join with `since`.                                                        |
| `feedHistoryBytes`     | 1 MiB   | The size (JSON) of the feed ops that each room keeps.                                                             |
| `roomIdleMs`           | 600000  | The time after which the server forgets a room with no members, and its feed history.                             |
| `maxConnections`       | 10000   | The open connections. A new WebSocket closes with 1013; a new SSE stream gets 503; Socket.IO refuses the connect. |
| `maxQueue`             | 1000    | The frames of one connection that wait. Over it, a frame gets `rate-limited`.                                     |
| `maxMessagesPerSecond` | 200     | The frames per second of one connection. Over it, a frame gets `rate-limited`.                                    |
| `helloTimeoutMs`       | 10000   | The time for the `hello` of a new connection. Then it closes with 1008.                                           |
| `pingMs`               | 30000   | The time between two WebSocket pings. A socket with no pong in that time ends.                                    |
| `maxBufferedBytes`     | 4 MiB   | The bytes that wait to go to a client (WebSocket buffer, SSE stream). Over it, the connection closes with 1013.   |
| `maxSignalBytes`       | 16384   | The UTF-8 size of the JSON of the `data` of one signal. Over it, the signal gets `too-large`.                     |
| `maxSignalsPerSecond`  | 20      | The signals per second of one connection. Over it, a signal gets `rate-limited`.                                  |
| `signalBurst`          | 60      | The signals that one connection can send at once.                                                                 |

### Signals

With `signals`, the server speaks protocol version 2 and relays the `signal` frame of
`@dovetail-ts/call` from one peer to one other peer in the same room (ADR 0033). It does not
store a signal. It refuses a signal to a room that the sender did not join (`not-joined`), and
drops a signal to a session that is not in the room. Without `signals`, the server speaks version
1 only, and nothing changes. With a bus, a signal to a session on another server goes on the
bus. Read [More than one server](#more-than-one-server).

`turnCredentials({ secret, urls, user, ttlSeconds })` makes one ICE server with time-limited TURN
credentials, in the format of the TURN REST API (coturn `use-auth-secret`). The user name is
`<expiry>:<user>`, and the credential is the base64 HMAC-SHA1 of the user name with the shared
secret. The default lifetime is one day. Dovetail runs no TURN server and has no default ICE
server.

```ts
const server = createDovetailServer({
  authenticate,
  authorize,
  signals: (user, room) => room.startsWith('meet:'),
  iceServers: async user => [
    await turnCredentials({
      secret: process.env.TURN_SECRET ?? '',
      urls: ['turn:turn.example.com:3478', 'turns:turn.example.com:5349'],
      user: user?.id,
    }),
  ],
})
```

`dovetailRoutes` checks the size of each WebSocket frame, also when you mount it with your own
`ws` server: a frame over `maxMessageBytes` closes the socket with 1009. Give your `ws` server
`maxPayload: maxMessageBytes` too, so that it does not read a large frame into memory.

When the history of a room does not have each op after the `since` of a join (the cursor is
older, the room was forgotten, or the server restarted), the `ack` has `reset: true` and no feed
follows. The client must load the room again. The first cursor of a room comes from the clock,
so a cursor of an earlier process never matches a new op.

The memory stores (`MemoryDocPersistence`, `MemoryNotificationStore`) are for development and
tests only. `MemoryDocPersistence({ maxDocBytes })` refuses an update that makes a document larger
than `maxDocBytes` (default 16 MiB of base64) with a `too-large` error.

A user can join only the own per-user room (`user:<id>`), whatever `authorize` answers.

| Method                        |                                                                                                                                                                                                           |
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
| `id`                          | The id of the server on the bus.                                                                                                                                                                          |
| `bus`                         | The bus of the server, or undefined.                                                                                                                                                                      |
| `sendFrame(frame)`            | Sends a frame of a `POST /sse` on the bus. False with no bus or when the bus fails. The routes use it.                                                                                                    |
| `close()`                     | Closes each connection, and stops the listener of the bus.                                                                                                                                                |

## More than one server

A server keeps each room in memory. When the app runs more than one server process, give each
server a `bus` (ADR 0027), and the same `docs` and `notifications` stores. The bus carries the
feed ops, the doc updates and the awareness states of each room to the other servers.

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
const server = createDovetailServer({ bus, docs, notifications /* and the hooks */ })
```

- The bus must give the messages of one server in their order. It can give a message back to its
  sender: the server skips its own messages.
- With a bus, each cursor has the id of the server (`c<seq>.<id>`). A client that connects again
  to another server gets `reset: true` at the join, and loads the room again.
- Two servers can apply the ops of two servers in a different order. When two servers change one
  record at the same time, their members can keep a different version until the next change.
- The bus must carry a doc update of `maxMessageBytes`. Postgres NOTIFY takes 8000 bytes or
  less: keep a large message in a table, and send its key.
- A message must come before each message that a server sends after its `publish` resolves.
  Postgres NOTIFY and Redis pub/sub do this.
- With a bus, each `POST /sse` sends its frame on the bus to the server of its stream (ADR 0028),
  so a POST can go to each server.
- With `signals`, a signal to a session that is not on the server of the sender goes on the bus
  as a `signal` message (ADR 0033). The server of the sender makes the checks. The server of
  the target gives it only to a session of version 2 in the room. Update all the servers before
  you turn `signals` on: an older server sends a `signal` of the bus to `onError`.
- `reauthorize` sends a `reauthorize` message, and each server checks its own sessions (ADR 0045).
  It rejects when the bus fails. An older server sends the message to `onError` and does no check,
  so update all the servers first.
- `MemoryServerBus` is a bus in memory, for tests with two servers in one process.

## Postgres

`@dovetail-ts/server/postgres` has the stores and the bus on Postgres (ADR 0028). It has no
runtime dependency: give it a `pg.Pool`, a `Pool` of `@neondatabase/serverless`, or PGlite.

```ts
import pg from 'pg'
import { createDovetailServer, listen } from '@dovetail-ts/server'
import {
  PostgresDocPersistence,
  PostgresNotificationStore,
  PostgresServerBus,
  migrate,
  pgListener,
} from '@dovetail-ts/server/postgres'

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })
await migrate(pool)
// The LISTEN needs a connection of its own: a direct URL, not a pooler in transaction mode.
const connect = async () => {
  const client = new pg.Client({ connectionString: process.env.DATABASE_LISTEN_URL })
  await client.connect()
  return client
}
const bus = await PostgresServerBus.open({ db: pool, listener: pgListener(connect) })
const server = createDovetailServer({
  docs: new PostgresDocPersistence(pool),
  notifications: new PostgresNotificationStore(pool),
  bus,
  // and the hooks
})
await listen(server, { port: 3000, path: '/dovetail' })
```

| Export                      |                                                                                                                                                              |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `migrate(db)`               | Makes the tables (`dovetail_docs`, `dovetail_doc_updates`, `dovetail_notifications`, `dovetail_bus`) when they are not there. Each instance can call it.     |
| `POSTGRES_SCHEMA`           | The SQL of the tables, for a host with its own migrations.                                                                                                   |
| `PostgresDocPersistence`    | The doc updates. `maxDocBytes` (default 16 MiB) limits each document, also over more than one instance. `compact(room, doc, merge)` merges them into one.    |
| `PostgresNotificationStore` | The notifications, one JSON row each.                                                                                                                        |
| `PostgresServerBus.open()`  | A `ServerBus` on LISTEN/NOTIFY. Options: `db`, `listener`, `channel` (default `dovetail`), `maxPayload` (default 7000 bytes), `onError`. `close()` stops it. |
| `pgListener(connect)`       | A LISTEN on a client of its own. After a drop, it connects again after `retryMs` (default 1000) and sends each LISTEN again. PGlite needs no adapter.        |

- A message over `maxPayload` goes into `dovetail_bus`, and the NOTIFY has its id. Each such
  insert deletes the rows that are older than one hour.
- A NOTIFY with no listener is lost. While the LISTEN connection is down, the members of the
  server do not get the changes of the other servers.
- Each query is one statement, so the stores work through a pooler in transaction mode.
- The updates of a document stay until a compaction (ADR 0029). Run
  `docs.compact(room, doc, Y.mergeUpdates)` from a job, for each row of `dovetail_docs`. An append
  during the compaction stays, and of two compactions at one time, only one changes the document.

## On Vercel

A Vercel Function with Fluid compute can serve the routes, the WebSocket too. Each request can go
to a different instance, so use the Postgres stores and bus. `nodeServer(server, { path })` gives
the Node HTTP server, with the WebSocket upgrade, before it listens. The function exports it:

```ts
// The entry of the function, for example api/dovetail.ts
import { createDovetailServer, nodeServer } from '@dovetail-ts/server'
// ...the pool, the bus and the stores, as in "Postgres"
const server = createDovetailServer({ docs, notifications, bus /* and the hooks */ })
export default nodeServer(server, { path: '/dovetail' })
```

- Send each path under `/dovetail` to the function, and set its `maxDuration`. At `maxDuration`
  Vercel closes the WebSocket. The client connects again, maybe to another instance: it gets
  `reset: true` at the join, and loads its rooms again.
- On Neon, give the pooled URL to the pool, and the direct URL to the LISTEN.
- SSE works too: each `POST /sse` goes on the bus to the instance of its stream.

## In a browser

`@dovetail-ts/server/browser` has no Node HTTP code and no `ws`. It exports
`createDovetailServer`, `DovetailServer`, the memory stores, and `inPageServer(options)`: a
server core and the client transports of the same page. A demo or a story runs a full server
with it.

```ts
import { Connection } from '@dovetail-ts/core'
import { inPageServer } from '@dovetail-ts/server/browser'

const page = inPageServer({ authenticate: token => (token === 't1' ? { id: 'u1' } : null) })
const connection = new Connection({
  transport: page.connect,
  network: page.network,
  getToken: () => 't1',
})
connection.connect()
page.network.set('offline') // the open transports close, and the client sees offline
```

- `inPageServer(options)` takes the options of `createDovetailServer`. It gives `server`,
  `connect()` (a new `ClientTransport`) and `network`.
- Each message goes as text through `parseMessage`, in a new task. With `options.clock`, the
  messages wait for the clock, so a test with a `FakeClock` moves them with `tick`.
- `network` has `isOnline`, `subscribe(listener)` and `set('online' | 'offline')`. Offline, the
  open transports close with the code 1006, and a new one does not open.
- The tests of Dovetail use `FakeHub` of `@dovetail-ts/test-support`. It has the slow and
  flaky modes too.

## The HTTP routes

`dovetailRoutes(server)` gives a Hono app. `listen(server, { port, hostname, path })` serves it
on Node with `ws` and Socket.IO, and gives `{ port, url, close() }`. `nodeServer(server, { path })`
gives the Node HTTP server with `ws` and Socket.IO before it listens, for example for a Vercel
Function.

| Route                          |                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /ws`                      | The WebSocket endpoint.                                                                                                                                                                                                                                                                                                                                  |
| `GET /sse`                     | The SSE stream. Its first event is `open` with `{ connection }`.                                                                                                                                                                                                                                                                                         |
| `POST /sse`                    | One client frame, with the `Dovetail-Connection` header (the id of the `open` event) and the `Authorization` header of the stream. 202, or 404 (unknown id), 403 (other `Authorization`). The body limit is `maxMessageBytes`. With a bus: 202 when the bus has the frame, or 503. The server of the stream ends the stream for another `Authorization`. |
| `GET /notifications`           | A page of the notifications of the user of `Authorization: Bearer <token>`. Query: `filter` (`unread`, `all`, `archived`), `before` (the `meta.next` of the page before), `limit`. The answer has `data` and `meta: { next, unread }`.                                                                                                                   |
| `POST /notifications/read-all` | Marks each unread notification as read. The answer is `{ meta: { updated } }`.                                                                                                                                                                                                                                                                           |

### Socket.IO

`listen` and `nodeServer` add the Socket.IO endpoint at `socket.io` under `path` (ADR 0032). It
is not a route of `dovetailRoutes`, because Socket.IO attaches to the Node HTTP server. Use
`@dovetail-ts/transport-socketio` on the client.

- `socketIo: false` gives no Socket.IO endpoint.
- `socketIo: { cors: { origin: 'https://app.example' } }` gives Socket.IO server options. The
  server sets `path`, `serveClient` (false) and `maxHttpBufferSize` (`maxMessageBytes`) itself.
- `attachSocketIo(http, server, { path, io })` adds the endpoint to your own Node HTTP server,
  and gives the Socket.IO server. Stop it with `disconnectSockets(true)` and `engine.close()`.

```ts
import { createServer } from 'node:http'
import { attachSocketIo, createDovetailServer } from '@dovetail-ts/server'

const http = createServer(app)
attachSocketIo(http, createDovetailServer(options), { path: '/dovetail/socket.io' })
http.listen(3000)
```

Each frame is the string argument of a `frame` event, both ways. Before the server disconnects
a client, it sends a `close` event with `{ code, reason }`. A new connection over
`maxConnections` gets a connect error. A packet over `maxMessageBytes` closes the connection.
`pingMs` is the ping interval of Socket.IO.

A HTTP long-polling session must go to one server process. An app with more than one process
needs sticky sessions, or `transports: ['websocket']` on the client.

The rules of the server (the order of messages, the doc sync of an opaque server, the writes
to a per-user room) are in `docs/protocol.md` and ADR 0012.
