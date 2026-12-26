# @dovetail-ts/core

The client core of Dovetail: the connection, the optimistic ledger, the offline queue, the
sync of CRDT documents and presence. It has no framework code. The Ember addon wraps the
`state` and the events of each class to make them reactive.

Part of [Dovetail](https://ember-workbench.dev/dovetail/). Not released yet.

## Connection

`Connection` connects to a Dovetail server over a transport. Its life cycle is a statechart
(`ConnectionMachine`): `idle`, `connecting`, `open`, `reconnecting`, `offline` and `closed`.

```ts
import { Connection } from '@dovetail-ts/core'
import { WebSocketTransport } from '@dovetail-ts/transport-ws'

const connection = new Connection({
  transport: () => new WebSocketTransport({ url: 'wss://example.com/dovetail' }),
  getToken: () => session.token,
})
connection.connect()
```

| Option              | Default                      | What it does                                                                                                            |
| ------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `transport`         | (required)                   | Makes a new transport for each attempt.                                                                                 |
| `getToken`          | none                         | The auth hook. The connection calls it before each attempt.                                                             |
| `network`           | `browserNetwork()`           | The online state of the device.                                                                                         |
| `clock`             | `globalThis`                 | The timers of the backoff, the ack timeout and the heartbeat.                                                           |
| `backoff`           | `{ base: 500, max: 30_000 }` | The steps of the reconnect delay. The jitter makes each delay between half and all of a step.                           |
| `ackTimeout`        | `15_000`                     | The time to wait for a welcome or an answer. After it, the client connects again, or the request gets a `NetworkError`. |
| `heartbeatInterval` | `30_000`                     | The time between two pings. A ping with no pong in `ackTimeout` moves the state to `reconnecting`. 0 sends no ping.     |
| `joinUserRoom`      | `false`                      | Joins the per-user room of the user, for notifications.                                                                 |
| `client`            | none                         | The name and the version of the client, for the hello.                                                                  |
| `onError`           | `console.error`              | Gets each error that a listener throws. The other listeners still get the message.                                      |

The members:

- `state`, `isOpen`, `isOnline`, `attempt`, `session`, `version`, `user` and `error`.
- `connect()` and `close()`.
- `onStateChange(listener)`, `onMessage(type, listener)`, `onFeed(room, listener)`,
  `onJoin(room, listener)` and `onReset(room, listener)`. Each one returns a function that stops
  it. `onJoin` runs after each join ack, also after a reconnect. `onReset` runs before it when
  the ack has `reset: true`: the server could not send each change after the cursor of the
  client, so the client must load the data of the room again (ADR 0024).
- `retain(room)` joins a room and gives a release function. The connection leaves the room
  when the last holder releases it. Use it, not `join` and `leave`, when more than one part of
  an app uses a room.
- `holders(room)` gives the number of holders of a room (the `retain` calls that are not
  released). `onHoldersChange(listener)` runs with the room after each change.
- `join(room, since?)` and `leave(room)`. After a reconnect, the connection joins each room
  again with the last feed cursor. A join with `since` keeps that cursor until the replay feed
  moves it, so a drop before the replay loses no op. A `reset` ack sets the cursor to the ack
  cursor. A join that the server refuses or that fails rejects its waiters, and the next `join`
  sends it again. A held room (`retain`) whose join gets `rate-limited`, `internal` or no answer
  joins again with backoff while the connection stays open. A `forbidden` join does not.
- `write(id, room, op)` gives `{ status: 'ack' }` or `{ status: 'reject' }`.
- `ping()` resolves at the pong. The server handles the messages of a connection in order, so
  at the pong it has each message that was sent before the ping.
- `send(message)` sends one message. It throws a `NetworkError` when the connection is not
  open.

A request fails with a `NetworkError` when the connection is not open, when it closes before
the answer, when no answer comes in `ackTimeout`, or when the server answers `rate-limited` or
`internal`. A caller can retry it. A `ProtocolError`
is an error that a retry cannot fix.

## The sync client: ledger and queue

`SyncClient` sends the local changes of the store through the optimistic ledger and the
offline write queue (ADR 0004, ADR 0005). Each tab has one. The leader tab (Web Locks) sends
the queue, and tells the other tabs about each answer over a BroadcastChannel. The server does
not feed a write back to its sender, so each tab applies the ack of a write that another tab
made (the ack document, or else the op) as a server state. All tabs show each write.

```ts
import { SyncClient, WriteQueue, openDovetailDB } from '@dovetail-ts/core'
import { storeSink } from '@dovetail-ts/warp-drive'

const sync = new SyncClient({
  connection,
  sink: storeSink(store),
  queue: new WriteQueue(await openDovetailDB()),
})
await sync.start()
const stop = sync.subscribe('note:1')
await sync.write('note:1', {
  op: 'upsert',
  document: { data: { type: 'note', id: '1', attributes: { title: 'Plan' } } },
})
```

- `state` is a `SyncState`: `connection`, `online`, `leader`, `queued`, `deadLetters` and
  `errors`. `onChange(listener)` runs after each change.
- `write(room, op)` applies the change at once and puts it in the queue.
- `subscribe(room)` puts the store feed of the room in the store. After a join with
  `reset: true`, the `reload(room)` option of the host loads the room again (see below).
- `retry(id)` sends a dead letter again. `discard(id)` removes it and the writes that depend on
  it, and their changes roll back.
- `stop()` waits for the send in flight and for each queue read, then gives the leader lock to
  another tab. After it, the host can close the database.

A write that gets no answer in the ack timeout, or a `rate-limited` error, stays in the queue
and goes again after the backoff, so the queue does not stop. A write that the server rejects goes to the dead letters, and so does a write to a room
that the server does not let the user join. The leader holds the room of a write only for the
send. A write to a temporary id that has a server id goes out with the server id.

The `reload(room)` option gets a subscribed room after a join with `reset: true`, and gives
`{ documents, complete? }`, for example from an HTTP request. The documents go through the
ledger, so the pending local changes stay on top. With `complete: true`, the client removes each
record of the room feed that the documents do not have, except a record that the feed of another
subscribed room gave. The feed ops that come during the reload apply after it. Without
`reload`, a reset changes only the cursor.

The parts are also exported: `OptimisticLedger` (on a `StoreSink`), `WriteQueue`,
`openDovetailDB`, `tempId`, `tempIdMapping`, `remapOp` and `backoffDelay`.

## The file outbox

`FileOutbox` keeps files in IndexedDB until the app sent them (ADR 0044). The files stay after a
reload. It needs no `Connection` and no Dovetail server. The app gives the sender.

```ts
import { FileOutbox, OutboxQuotaError, openOutboxDB } from '@dovetail-ts/core'

const outbox = new FileOutbox({
  db: await openOutboxDB(),
  async send(file, { signal }) {
    const response = await fetch(`/uploads/${file.id}`, {
      method: 'PUT',
      body: file.blob,
      signal: AbortSignal.any([signal, AbortSignal.timeout(600_000)]),
    })
    if (!response.ok) {
      throw Object.assign(new Error(response.statusText), { status: response.status })
    }
  },
})
await outbox.start()

try {
  await outbox.add(input.files ? [...input.files] : [], { meta: { note: '7' } })
} catch (error) {
  if (error instanceof OutboxQuotaError) showMessage('The storage is full. The file was not saved.')
  else throw error
}
```

- `send(file, { signal, onProgress })` sends one file. `file` has `id`, `batch`, `name`, `type`,
  `size`, `meta`, `attempts` and `blob`. The file leaves the outbox when the promise resolves.
  - An error with a `status` of 400 to 499 makes the file dead at once. After each other error,
    the outbox sends the file again after a backoff, for as long as the file is in the outbox.
  - Each send starts from the beginning. `onProgress(loaded)` takes the number of bytes. `fetch`
    gives no upload progress: use `XMLHttpRequest` for it.
  - The sender must have a timeout, because the outbox waits for its promise.
  - The server can get a file two times, when the page closes just after the send. Use `file.id`
    to find the duplicate.
- Only the leader tab sends, one file at a time. While a file waits for its backoff, the next
  file goes.
- `add(files, { batch, name, meta })` saves all the files or none. It rejects with an
  `OutboxQuotaError` when the storage is full. Each `add` makes a new batch, or takes `batch`.
- `retry(id)` sends a dead file again. `discard(id)` removes a file in any state. `blob(id)` gives
  the data, for example for a preview.
- `state` is an `OutboxState`: `online`, `leader`, `files` (each with `state`: `waiting`, `sending`
  or `dead`, and `loaded`), `sent`, `counts` and `progress` (0 to 1). `sent` is in memory only.
- `onChange`, `onSent`, `onDead` and `onBatchDrained` add a listener in this tab, and return a
  function that stops it. Each tab gets each event. For work that must occur one time, look at
  `state.leader`.
- A batch drains when its last file leaves the outbox: sent or discarded. A dead file is in the
  outbox.
- `stop()` aborts the send and gives the lead to another tab. Then close the database.

Safari has no Background Sync, so the page must be open to send. A browser can delete the data of
a site that is not in use: call `navigator.storage.persist()` to ask it to keep the files.

## Documents

`DocSession` syncs one CRDT document of a room (a `DocHandle` of `@dovetail-ts/crdt`).

```ts
import { DocSession, IndexedDBDocStorage, openDovetailDB } from '@dovetail-ts/core'
import { yjsEngine } from '@dovetail-ts/crdt-yjs'

const session = new DocSession({
  connection,
  room: 'note:1',
  doc: 'body',
  handle: yjsEngine().create(),
  storage: new IndexedDBDocStorage(await openDovetailDB()),
})
await session.start()
session.onSyncChange(synced => console.log(synced))
// Later:
await session.destroy()
```

- `start()` applies the stored updates of an earlier page and joins the room. The session
  listens to the document from its constructor, so a local update before `start()` goes to the
  storage, and the first join sends it.
- After each join, the session sends `doc-sync` step 1 and applies each step 2 answer. It skips
  an empty step 2.
- Each local update goes to the `DocStorage` and, when the room is joined, to the server as a
  `doc-update`. After each join, the session sends the stored updates again.
- The session clears the storage only after a ping comes back, because then the server has
  the updates. `synced` is then true.
- The room awareness goes to `handle.awareness`. The remote ids are the session ids of the
  protocol.
- `destroy()` stops the sync and releases the room. The updates that the server does not have
  stay in the storage.

`IndexedDBDocStorage` keeps the updates in the same database as the write queue. All tabs
share the rows, so `clear` removes only the rows that the storage loaded or appended. It takes the
database or a promise of it (`new IndexedDBDocStorage(openDovetailDB())`), so a host can make
the session before the database opens.
`MemoryDocStorage` of `@dovetail-ts/crdt` keeps them in memory.

## Presence

`PresenceRoom` gives the presence of the clients of a room: the avatar stack, the live
pointers and the typing indicator use it.

```ts
import { PresenceRoom } from '@dovetail-ts/core'

const presence = new PresenceRoom({
  connection,
  room: 'board:1',
  user: { id: 'u1', name: 'Ann', color: '#cc3333', avatarUrl: 'https://example.com/ann.png' },
})
const stop = presence.subscribe(state => render(state.self, state.peers))
container.addEventListener('pointermove', event => {
  const box = container.getBoundingClientRect()
  presence.setPointer({ x: event.clientX - box.left, y: event.clientY - box.top })
})
input.addEventListener('input', () => presence.typing())
```

| Option               | Default      | What it does                                                              |
| -------------------- | ------------ | ------------------------------------------------------------------------- |
| `user`               | (required)   | `{ id, name, color, avatarUrl? }`. `color` is a hex color.                |
| `connection`, `room` | none         | A room without a document. The presence room joins it.                    |
| `awareness`          | none         | The awareness of a document (`docSession.handle.awareness`).              |
| `clock`              | `globalThis` | The timers.                                                               |
| `awayAfter`          | `60_000`     | The idle time after which the status is `away`.                           |
| `typingTimeout`      | `3_000`      | The time after the last `typing()` after which typing stops.              |
| `pointerThrottle`    | `50`         | The smallest time between two pointer sends. The last one is always sent. |
| `awarenessRenewal`   | `15_000`     | The time between two sends of the local state.                            |

- `state` is `{ self, peers }`. Each change makes a new object. Each `Presence` has `user`,
  `status` (`online` or `away`), `typing`, `pointer` (`{ x, y }` or null) and `extra` (the other
  JSON fields). Each peer also has its `clientId`.
- `subscribe(listener)` runs after each change, and returns a function that stops it.
- `activity()` marks the user as active. `setPointer` and `typing` also do this.
- `setPointer(pointer)`, `typing()`, `stopTyping()` and `set(fields)` change the local state.
- `destroy()` stops the timers and leaves the room. On the awareness of a document, it removes
  the presence fields but keeps `user`, because the editor carets use it.

Remote states are not trusted. `readPresence(state)` checks each one: a state with no valid
user is not a peer, and a field that is not valid gets its default. A color that is not a hex
color (`isHexColor`: `#rgb`, `#rgba`, `#rrggbb` or `#rrggbbaa`) becomes gray, an `avatarUrl` that is not `https:` is dropped, and `extra` never has
the keys `__proto__`, `constructor` or `prototype`.

`linkAwareness(connection, room, awareness)` is the part that connects the `awareness`
messages of a room to a `DocAwareness`. `DocSession` and `PresenceRoom` use it.

## Other exports

- `browserNetwork()` and `ALWAYS_ONLINE`: network signals.
- `browserLocks()`, `LOCAL_LOCKS` and `browserChannel(name)`: the tab coordination.
