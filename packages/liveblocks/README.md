# @dovetail-ts/liveblocks

The Liveblocks adapter: doc sync, presence and the store feed.

Part of [Dovetail](https://ember-workbench.dev/dovetail/).

| Kind        | Supported | How                                                        |
| ----------- | --------- | ---------------------------------------------------------- |
| `StoreFeed` | Yes       | `liveblocksStoreFeed`: feed messages that the server sends |
| `DocSync`   | Yes       | `liveblocksSync`: `@liveblocks/yjs` (Yjs only)             |
| `Presence`  | Yes       | `liveblocksPresence`: the room presence, as the awareness  |

`kinds` has the same list: `['StoreFeed', 'DocSync', 'Presence']`.

## Use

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

## Doc sync

`liveblocksSync(room, handle, options?)` gives the Yjs document of the handle to a
`LiveblocksYjsProvider`, and gives back the provider. `options` are the provider options of
`@liveblocks/yjs`. `provider.destroy()` stops the sync.

`@liveblocks/yjs` supports Yjs only. A handle of another engine gives an `EngineError` (ADR 0002).

## Presence

`liveblocksPresence(room, awareness, { key? })` puts the local awareness state in the presence
field `key` (default `dovetail`) of the room. It applies the same field of each other user to
the awareness, with the connection id as the client id. A user that leaves the room goes out
of the awareness. It works with the awareness of each engine. The function gives back a
function that stops it, removes the remote states and clears the local presence field.

Do not use the key `__yjs`. `@liveblocks/yjs` keeps its own awareness in that field.
If the app declares a `Presence` type for Liveblocks, add the field to it, for example
`dovetail: JsonObject | null`.

## Store feed

`liveblocksStoreFeed(room, sink)` applies the ops of each Dovetail `feed` message that the
server broadcasts to the room. The backend sends the feed message with the "broadcast event"
endpoint of the Liveblocks REST API, as the event body:

```json
{
  "type": "feed",
  "room": "notes-42",
  "cursor": "17",
  "ops": [{ "op": "delete", "ref": { "type": "note", "id": "1" } }]
}
```

- Only an event of the REST API (connection id -1) can change the store. The adapter ignores
  the events of other clients, because each client of the room can broadcast.
- Each event goes through `parseMessage`. The adapter ignores an event that is not a valid
  `feed` message, or that names another room.
- A broadcast gets only to the clients that are in the room at that time. Load the records
  over HTTP when a client enters the room.
- `sink` is a `StoreSink` (`apply(op)`), as the one of `@dovetail-ts/core`. With the optimistic
  ledger, give `{ apply: op => ledger.receive(op) }`, so the feed does not overwrite the
  pending local changes (ADR 0011).

## Tests

The unit tests use a fake room with the parts of a Liveblocks `Room` that the adapter uses. A
compile-time check makes sure that a real `Room` has these parts. The live test runs only when
`LIVEBLOCKS_PUBLIC_KEY` has the public key (`pk_...`) of a Liveblocks project.
