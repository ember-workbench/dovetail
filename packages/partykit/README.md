# @dovetail-ts/partykit

The PartyKit and PartyServer adapter: doc sync, presence and the store feed.

Part of [Dovetail](https://ember-workbench.dev/dovetail/).

| Kind        | Supported | How                                                     |
| ----------- | --------- | ------------------------------------------------------- |
| `StoreFeed` | Yes       | `PartySocketTransport`, to a party that runs Dovetail   |
| `DocSync`   | Yes       | `partykitSync`, to a y-partykit party (Yjs only)        |
| `Presence`  | Yes       | `partykitSync` (the Yjs awareness), or the Dovetail one |

`kinds` has the same list: `['StoreFeed', 'DocSync', 'Presence']`.

## Doc sync and presence

```ts
import { yjsEngine } from '@dovetail-ts/crdt-yjs'
import { partykitSync } from '@dovetail-ts/partykit'

const handle = yjsEngine().create()
const provider = partykitSync(handle, { host: 'my-app.me.partykit.dev', room: 'notes-42' })

provider.on('sync', (synced: boolean) => console.log(synced))
provider.destroy()
```

`partykitSync(handle, options)` takes the options of `YPartyKitProvider` (`party`, `params`,
`connect` and the other options), without `awareness`, and the `host` and the `room`. It gives
back the `YPartyKitProvider`.

- The provider uses the Yjs document and the awareness of the handle. Presence thus needs no
  bridge, and the Tiptap carets work.
- `provider.destroy()` stops the sync. The handle and its awareness stay usable.
- y-partykit supports Yjs only. A handle of another engine gives an `EngineError` (ADR 0002).

## The store feed

`PartySocketTransport` is a Dovetail `Transport` over `partysocket`. Give it to the
`Connection` of `@dovetail-ts/core` as the transport factory:

```ts
import { PartySocketTransport } from '@dovetail-ts/partykit'

const transport = () =>
  new PartySocketTransport({ host: 'my-app.me.partykit.dev', party: 'dovetail', room: 'app' })
```

- The transport opens once and does not reconnect. The `Connection` makes a new transport for
  each attempt, with its own backoff (ADR 0011). A `close()` while the socket opens closes the
  socket and rejects `open()`, so no socket stays open.
- Each frame of the party goes through `parseMessage`. A frame that is not valid closes the
  transport with the code 1007.
- Through this connection, the store feed, doc sync and presence all use the Dovetail
  protocol, with any engine.

## The party side

The party must speak the Dovetail protocol. Use the server core of `@dovetail-ts/server`: a
PartyServer connection has `send(text)` and `close(code, reason)`, so it is a `TextSink`.

```ts
import { Server } from 'partyserver'
import type { Connection, WSMessage } from 'partyserver'
import { TextSocket, createDovetailServer } from '@dovetail-ts/server'

const dovetail = createDovetailServer({/* hooks */})
const sockets = new Map<string, TextSocket>()

export class Dovetail extends Server {
  onConnect(connection: Connection) {
    const socket = new TextSocket(connection)
    sockets.set(connection.id, socket)
    dovetail.accept(socket)
  }
  onMessage(connection: Connection, message: WSMessage) {
    if (typeof message === 'string') sockets.get(connection.id)?.receive(message)
  }
  onClose(connection: Connection, code: number, reason: string, wasClean: boolean) {
    sockets.get(connection.id)?.closed({ code, reason, wasClean })
    sockets.delete(connection.id)
  }
}
```

This package does not ship this helper, because it needs `@dovetail-ts/server` and
`partyserver` as dependencies.

## Tests

The unit tests do not open a socket. The live test runs only when `PARTYKIT_HOST` names a host
with a y-partykit party, for example `127.0.0.1:1999`.
