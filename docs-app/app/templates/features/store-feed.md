# Subscriptions and the store feed

The store feed moves store records from the server to the client. The client puts the JSON:API
documents and deletes in the WarpDrive store. Store records do not use CRDTs: only documents (the
Tiptap content and other shared state) use them.

## The feed message

The server sends the changes of a room in `feed` messages, in server order. Each op is an `upsert`
of a JSON:API document or a `delete` of one record. `cursor` marks the position after the ops.

```json
{
  "type": "feed",
  "room": "note:1",
  "cursor": "c45",
  "ops": [
    {
      "op": "upsert",
      "document": { "data": { "type": "note", "id": "1", "attributes": { "title": "Plan" } } }
    },
    { "op": "delete", "ref": { "type": "note", "id": "2" } }
  ]
}
```

## Subscribe to a room

In Ember, `dovetail.subscribe(owner, room)` puts the feed of a room in the store until `owner` is
destroyed. Without Ember, use the sync client:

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
```

`subscribe` counts the subscribers of each room. It leaves the room when the last one stops.

- At a join, the server answers `ack` with the cursor of the room. When the join has `since`, the
  server then sends the feed after that cursor. The server keeps the last 1000 ops of each room
  for this (`feedHistory`).
- The feed sends changes, not the first state. Load the records with the API of your app, and
  give the page to `sync.ledger.receive({ op: 'upsert', document })`, so it rebases on the
  writes that wait. For a small state that the server has in memory or in a cache, a
  [snapshot provider](#snapshot-providers) can send the first state.
- When the server cannot send each change after that cursor (its history is shorter, it forgot
  the room, or it restarted), the `ack` of the join has `reset: true` and the current cursor, and
  no feed comes after it. The client loses the changes in the gap. The `reload` option loads the
  room again (see below).

## Snapshot providers

A snapshot provider gives the state of a room now. The server calls each provider when a member
joins a room with no `since`, or when the join gets `reset`. It sends the documents in a `feed`
after the `ack`, with the cursor of the `ack`. A client needs no change: the documents are
upserts as each other feed has them.

```ts
const stop = server.snapshot((room, user) =>
  room === 'board:1' ? [{ data: { type: 'board', id: '1', attributes: board } }] : null,
)
```

- The Rails gem has `server.snapshot { |room, user| ... }`. The Python server has
  `server.snapshot(provider)`, and the provider can be a coroutine function.
- A provider runs after the `authorize` hook let the member join. It gets the user, so it can
  give less to some users.
- Keep a snapshot small: at most the state of one screen. Each join pays for it. For a large
  list, use the API of your app.
- An error of a provider goes to `onError`. The join still succeeds.
- [Live job status](jobs.md) uses a provider, so a page that loads later shows the jobs that run.

## Load a room again after a reset

Give the sync client a `reload(room)` hook. The client calls it for a subscribed room after a
join ack with `reset: true`. The hook gives a `RoomReload`: `{ documents, complete? }`.

```ts
import type { RoomReload } from '@dovetail-ts/core'

const sync = new SyncClient({
  connection,
  sink: storeSink(store),
  queue: new WriteQueue(await openDovetailDB()),
  // The API of the app gives a list of JSON:API documents: all the records of the room.
  reload: async (room): Promise<RoomReload> => {
    const response = await fetch(`/api/rooms/${encodeURIComponent(room)}/records`)
    return { documents: await response.json(), complete: true }
  },
})
```

- Each document goes through the ledger, so the pending local writes stay on top.
- With `complete: true`, `documents` has each record of the room. The client removes each record
  that the feed of the room gave and that the documents do not have. A record that the feed of
  another subscribed room gave stays.
- The feed ops that come during the reload apply after it.
- When the hook throws, the room keeps its records, and the feed goes on.
- Without `reload`, a reset changes only the cursor.
- In Ember, give the hook in the `sync` option of `configure()`: `sync: { reload }`.
- `connection.onReset(room, listener)` is the lower-level hook: read [Connection](connection.md).

## The store sink

`storeSink(store, options?)` of `@dovetail-ts/warp-drive` is a `StoreSink` on a WarpDrive store:

- An upsert calls `store.push` with the overload that fits the data: one resource, a list or
  null. It keeps only the `related` and `self` links, because WarpDrive takes only those.
- A delete unloads the record (`peekRecord`, then `unloadRecord`).
- `peek(ref)` reads the cached resource, so a rollback can put back a loaded record.
- `codec` changes each document before the push. Use it for Millwork codecs.

```ts
const sink = storeSink(store, {
  codec: document => decodeDates(document),
})
```

A `StoreSink` is `apply(op)` and an optional `peek(ref)`. Another store can implement it.

## All server ops go through the ledger

The sync client gives each server op of a subscribed room to the optimistic ledger, and the
ledger gives it to the sink. A direct `store.push` of a feed op would overwrite a local change
that waits for its ack. Read [Optimistic updates](optimistic-updates.md).

## Feeds from a hosted provider

Supabase and Liveblocks can also feed the store: read [Hosted adapters](hosted-adapters.md).
