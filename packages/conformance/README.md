# @dovetail-ts/conformance

The protocol conformance suite. It runs against any Dovetail server. The Node server
(`@dovetail-ts/server`), the Rails gem (`dovetail-rails`), the Django package
(`dovetail-django`) and the FastAPI package (`dovetail-fastapi`) pass it (ADR 0001, ADR 0012, ADR 0032).

Part of [Dovetail](https://ember-workbench.dev/dovetail/). Not released yet.

## Run the cases against your server

```ts
import { conformanceCases, runCase, transportWire } from '@dovetail-ts/conformance'
import { WebSocketTransport } from '@dovetail-ts/transport-ws'

for (const c of conformanceCases()) {
  await runCase(c, () => transportWire(new WebSocketTransport({ url: 'ws://localhost:3000/ws' })))
}
```

| Export                      |                                                                                            |
| --------------------------- | ------------------------------------------------------------------------------------------ |
| `conformanceCases()`        | The cases. Each case is a list of steps on the clients `a` and `b`.                        |
| `signalCases()`             | The cases of the `signal` frame (version 2). Only a server that carries signals runs them. |
| `runCase(case, connect)`    | Runs one case. It throws an error that names the step that failed.                         |
| `transportWire(transport)`  | Opens a transport with `sendText` and makes it a `WireClient`.                             |
| `matches(actual, expected)` | The match of an `expect` step: the expected fields, and arrays item by item.               |

Each step sends a message, sends text that is not valid, closes the connection, or expects the
next message on its connection. Each case has its own rooms, so the cases can share one server.

## The fixture contract

A case can only send and expect messages. So the server under test must install these hooks:

| Hook           | Rule                                                                                                                                                                                                                                |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `authenticate` | The server refuses a missing or blank token before the hook. The token `bad` is refused. Another token is the user id. The cases send the token `guest` when they need no user.                                                     |
| `authorize`    | The room `conformance:forbidden` is refused. In the room `conformance:read-only`, a join is allowed and a write is refused. Each other action is allowed.                                                                           |
| `handleWrite`  | A delete gets an ack with no document.                                                                                                                                                                                              |
|                | An upsert with the attribute `title: ""` gets a reject: status 422, and one error with the status `"422"` and the pointer `/data/attributes/title`.                                                                                 |
|                | An upsert of a `comment` with the attribute `notify` calls `notify(<notify>, …)` with the id `n-<comment id>`, the verb `commented`, the actor `user` of the writer and the target `comment`. Then it gets an ack with no document. |
|                | Each other upsert gets an ack with its document and the attribute `editedBy` (the user id).                                                                                                                                         |

`signalCases()` (protocol version 2, ADR 0033) needs two more hooks:

| Hook         | Rule                                                                            |
| ------------ | ------------------------------------------------------------------------------- |
| `signals`    | The room `conformance:signal-forbidden` is refused. Each other room is allowed. |
| `iceServers` | Gives `FIXTURE_ICE_SERVERS` for each user.                                      |

The signal cases also need the default signal limits: 16 384 bytes of `data`, and a burst of 60.

The Node fixture is `suite/fixture.ts`. The Rails fixture is
`ruby/dovetail-rails/conformance/server.rb`. The Python fixtures are
`python/dovetail-sync/conformance/server.py`, `python/dovetail-django/conformance/` and
`python/dovetail-fastapi/conformance/server.py`. Each of the last two folders also has a
`relay_server.py`: a relay with a WSGI app behind it.

## In this repo

`pnpm conformance` runs the suite:

- `suite/cases.suite.test.ts` checks that each case is a valid script of the protocol.
- `suite/node.suite.test.ts` runs the cases against the Node server, over WebSocket and SSE.
- `suite/rails.suite.test.ts` runs the cases against the Rails gem over ActionCable. The
  global setup (`suite/rails-server.ts`) starts the dummy Rails app on a free port.
