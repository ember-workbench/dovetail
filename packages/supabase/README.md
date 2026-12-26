# @dovetail-ts/supabase

The Supabase Realtime adapter: the store feed and presence.

Part of [Dovetail](https://ember-workbench.dev/dovetail/).

| Kind        | Supported | How                                                    |
| ----------- | --------- | ------------------------------------------------------ |
| `StoreFeed` | Yes       | `supabaseStoreFeed`: Postgres changes, as JSON:API ops |
| `DocSync`   | No        |                                                        |
| `Presence`  | Yes       | `supabasePresence`: channel presence, as the awareness |

`kinds` has the same list: `['StoreFeed', 'Presence']`.

## Store feed

```ts
import { createClient } from '@supabase/supabase-js'
import { supabaseStoreFeed } from '@dovetail-ts/supabase'

const supabase = createClient(url, anonKey)
const stop = supabaseStoreFeed(
  supabase,
  { apply: op => ledger.receive(op) },
  {
    tables: [
      { table: 'todos', type: 'todo', filter: 'list_id=eq.42' },
      {
        table: 'lists',
        type: 'list',
        resource: row => ({ attributes: { name: row['name'] ?? null } }),
      },
    ],
  },
)
```

`supabaseStoreFeed(client, sink, { tables, channel? })` listens to the Postgres changes of each
table on one channel. An insert or an update upserts the resource of the row. A delete removes
the record. The function gives back a function that stops it and removes the channel.

A `TableMapper` tells how a row becomes a resource:

| Field      | Default                              | What it does                       |
| ---------- | ------------------------------------ | ---------------------------------- |
| `schema`   | `public`                             | The schema of the table.           |
| `table`    | (required)                           | The table.                         |
| `filter`   | none                                 | A Postgres changes filter.         |
| `type`     | the table name                       | The resource type.                 |
| `id`       | `String(row.id)`                     | The resource id of a row.          |
| `resource` | each column but `id` in `attributes` | The other members of the resource. |

- Without `REPLICA IDENTITY FULL`, the old row of a delete has only the primary key. The
  delete uses the same `id` function, so let `id` read only the primary key columns.
- A row without an id gives no op. Each op goes through `parseMessage`, so an op that is not
  valid JSON:API does not get to the store.
- Supabase does not replay the changes that a client did not get while it was offline. Load
  the records over HTTP when a client joins the channel, and when it joins again.
- The feed does not write. Write with the Supabase client, and the feed brings the change
  back.
- `sink` is a `StoreSink` (`apply(op)`), as the one of `@dovetail-ts/core`. With the optimistic
  ledger, give `{ apply: op => ledger.receive(op) }`, so the feed does not overwrite the
  pending local changes (ADR 0011).
- Turn on the Realtime publication of each table in Supabase. Row level security applies to
  the changes that a client gets.

## Presence

```ts
import { supabasePresence } from '@dovetail-ts/supabase'

const stop = supabasePresence(supabase, handle.awareness, { channel: 'room:notes-42' })
```

`supabasePresence(client, awareness, { channel })` uses the client id of the awareness as the
presence key. After the channel joins, it tracks the local awareness state, and it tracks each
local change again. It applies the presence of each other key to the awareness, without
`presence_ref`. A key can have one state for each tab: the adapter uses the last one. It works
with the awareness of each engine. The function gives back a function that stops it, removes
the remote states and removes the channel.

## Tests

The unit tests use a fake client with the parts of a `SupabaseClient` that the adapter uses
(`SupabaseLike`). The payloads have the types of `@supabase/supabase-js`. A compile-time check
makes sure that a real `SupabaseClient` has these parts. The live test uses presence only, and
runs only when `SUPABASE_URL` and `SUPABASE_ANON_KEY` name a Supabase project.
