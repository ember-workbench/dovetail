# Hosted adapters

A hosted adapter connects Dovetail to a hosted real-time provider in place of a Dovetail server.
Each adapter declares the kinds that it supports.

## The kinds

| Kind        | Job                                                   |
| ----------- | ----------------------------------------------------- |
| `StoreFeed` | Pushes JSON:API documents and deletes into the store. |
| `DocSync`   | Moves CRDT updates for one document between peers.    |
| `Presence`  | Moves awareness state: user, status, cursor, typing.  |

Each adapter package exports `kinds`, a constant list of its kinds. A host can use one adapter for
each kind.

## The kinds matrix

| Adapter    | Package                   | `StoreFeed` | `DocSync` | `Presence` |
| ---------- | ------------------------- | ----------- | --------- | ---------- |
| Hocuspocus | `@dovetail-ts/hocuspocus` | No          | Yes       | Yes        |
| Liveblocks | `@dovetail-ts/liveblocks` | Yes         | Yes       | Yes        |
| PartyKit   | `@dovetail-ts/partykit`   | Yes         | Yes       | Yes        |
| Supabase   | `@dovetail-ts/supabase`   | Yes         | No        | Yes        |
| Neon       | `@dovetail-ts/neon`       | No (1.1)    | No        | No         |

The hosted adapters do not carry the `signal` frame of calls. A call on them reports that calls
are not available. Read [Calls](calls.md).

## Yjs only

Hocuspocus, `@liveblocks/yjs` and y-partykit support Yjs only. Each of these adapters checks the
handle first. A handle of another engine gives an `EngineError`:

```text
The Hocuspocus adapter supports the Yjs engine only. This document uses the "loro" engine.
```

## The store sink of a feed

A store feed takes a `StoreSink`. With the optimistic ledger, give
`{ apply: op => ledger.receive(op) }`, so a feed op does not overwrite a local change that waits.
Read [The store feed](store-feed.md).

## Hocuspocus

```ts
import { yjsEngine } from '@dovetail-ts/crdt-yjs'
import { hocuspocusSync } from '@dovetail-ts/hocuspocus'

const handle = yjsEngine().create()
const sync = hocuspocusSync(handle, {
  url: 'wss://collab.example.com',
  name: 'notes:42',
  token: () => getToken(),
})
sync.destroy()
```

- `hocuspocusSync(handle, options)` takes the configuration of `HocuspocusProvider`, without
  `document` and `awareness`. Give `url` or a shared `websocketProvider`.
- The provider uses the Yjs document and the awareness of the handle.
- `destroy()` stops the sync. The handle and its awareness stay usable.

## Liveblocks

```ts
import { createClient } from '@liveblocks/client'
import { yjsEngine } from '@dovetail-ts/crdt-yjs'
import { liveblocksPresence, liveblocksStoreFeed, liveblocksSync } from '@dovetail-ts/liveblocks'

const client = createClient({ authEndpoint: '/api/liveblocks-auth' })
const { room, leave } = client.enterRoom('notes-42', { initialPresence: {} })

const handle = yjsEngine().create()
const provider = liveblocksSync(room, handle)
const stopPresence = liveblocksPresence(room, handle.awareness)
const stopFeed = liveblocksStoreFeed(room, { apply: op => ledger.receive(op) })
```

- `liveblocksSync` gives the Yjs document to a `LiveblocksYjsProvider` (Yjs only).
- `liveblocksPresence(room, awareness, { key? })` puts the awareness in the presence field `key`
  (default `dovetail`). It works with each engine. Do not use the key `__yjs`.
- `liveblocksStoreFeed(room, sink)` applies the `feed` messages that your backend broadcasts with
  the "broadcast event" endpoint of the Liveblocks REST API. Only an event of the REST API
  (connection id -1) can change the store. A broadcast gets only to the clients in the room at that
  time, so load the records over HTTP when a client enters the room.

## PartyKit

```ts
import { yjsEngine } from '@dovetail-ts/crdt-yjs'
import { PartySocketTransport, partykitSync } from '@dovetail-ts/partykit'

const handle = yjsEngine().create()
const provider = partykitSync(handle, { host: 'my-app.me.partykit.dev', room: 'notes-42' })

const transport = () =>
  new PartySocketTransport({ host: 'my-app.me.partykit.dev', party: 'dovetail', room: 'app' })
```

- `partykitSync` gives the Yjs document and awareness to a y-partykit provider (Yjs only).
- `PartySocketTransport` is a Dovetail transport over `partysocket`. Give it to the `Connection`.
  The store feed, doc sync and presence then use the Dovetail protocol, with any engine. The
  party runs the server core of `@dovetail-ts/server`: the README of `@dovetail-ts/partykit` shows
  the party.

## Supabase

```ts
import { createClient } from '@supabase/supabase-js'
import { supabasePresence, supabaseStoreFeed } from '@dovetail-ts/supabase'

const supabase = createClient(url, anonKey)
const stopFeed = supabaseStoreFeed(
  supabase,
  { apply: op => ledger.receive(op) },
  { tables: [{ table: 'todos', type: 'todo', filter: 'list_id=eq.42' }] },
)
const stopPresence = supabasePresence(supabase, handle.awareness, { channel: 'room:notes-42' })
```

- The store feed listens to the Postgres changes of each table. An insert or an update upserts
  the resource of the row. A delete removes the record.
- A `TableMapper` tells how a row becomes a resource: `schema`, `table`, `filter`, `type`
  (default: the table name), `id` (default: `String(row.id)`) and `resource`.
- Without `REPLICA IDENTITY FULL`, the old row of a delete has only the primary key. Let `id` read
  only the primary key columns.
- Supabase does not replay the changes that a client did not get while it was offline. Load the
  records over HTTP when a client joins the channel, and when it joins again.
- The feed does not write. Write with the Supabase client, and the feed brings the change back.
- Turn on the Realtime publication of each table. Row level security applies to the changes.

## Neon is not released yet

Neon Realtime is in beta, and its transport protocol is not stable yet. So `@dovetail-ts/neon`
is not on npm: the package stays private in the repository. When it is released, it will push the
changes of a Neon live query into a `StoreSink`, with the row mapper of the Supabase adapter.
Until then, use Supabase, the Dovetail server or the Rails gem for a store feed.

## Live tests

Each adapter has a live test that runs only when an env key is set: `HOCUSPOCUS_URL`,
`LIVEBLOCKS_PUBLIC_KEY`, `PARTYKIT_HOST`, and `SUPABASE_URL` with `SUPABASE_ANON_KEY`.
