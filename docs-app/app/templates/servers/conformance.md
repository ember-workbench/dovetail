# Conformance

`@dovetail-ts/conformance` is the protocol conformance suite. It runs against any Dovetail server.
The Node server, the Rails gem, the Django package and the FastAPI package pass it. A new server or transport is done when it passes.

## Run the cases against your server

```ts
import { conformanceCases, runCase, transportWire } from '@dovetail-ts/conformance'
import { WebSocketTransport } from '@dovetail-ts/transport-ws'

for (const c of conformanceCases()) {
  await runCase(c, () => transportWire(new WebSocketTransport({ url: 'ws://localhost:3000/ws' })))
}
```

| Export                      | What it does                                                                 |
| --------------------------- | ---------------------------------------------------------------------------- |
| `conformanceCases()`        | The cases. Each case is a list of steps on the clients `a` and `b`.          |
| `runCase(case, connect)`    | Runs one case. It throws an error that names the step that failed.           |
| `transportWire(transport)`  | Opens a transport with `sendText` and makes it a `WireClient`.               |
| `matches(actual, expected)` | The match of an `expect` step: the expected fields, and arrays item by item. |

Each step sends a message, sends text that is not valid, closes the connection, or expects the
next message. Each case has its own rooms, so the cases can share one server.

## The fixture contract

The server under test must install these hooks:

| Hook           | Rule                                                                                                                                                                                                                                |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `authenticate` | The server refuses a missing or blank token before the hook. The token `bad` is refused. Another token is the user id. The cases send the token `guest` when they need no user.                                                     |
| `authorize`    | The room `conformance:forbidden` is refused. In the room `conformance:read-only`, a join is allowed and a write is refused. Each other action is allowed.                                                                           |
| `handleWrite`  | A delete gets an ack with no document.                                                                                                                                                                                              |
|                | An upsert with the attribute `title: ""` gets a reject: status 422, and one error with the status `"422"` and the pointer `/data/attributes/title`.                                                                                 |
|                | An upsert of a `comment` with the attribute `notify` calls `notify(<notify>, …)` with the id `n-<comment id>`, the verb `commented`, the actor `user` of the writer and the target `comment`. Then it gets an ack with no document. |
|                | Each other upsert gets an ack with its document and the attribute `editedBy` (the user id).                                                                                                                                         |

The Node fixture is `packages/conformance/suite/fixture.ts`. The Rails fixture is
`ruby/dovetail-rails/conformance/server.rb`. The Django fixture is
`python/dovetail-django/conformance/`. The FastAPI fixtures are
`server.py` and `relay_server.py` in `python/dovetail-fastapi/conformance/`. Copy one of them for a new server.

## In the Dovetail repo

`pnpm conformance` runs the suite:

- `suite/cases.suite.test.ts` checks that each case is a valid script of the protocol.
- `suite/node.suite.test.ts` runs the cases against the Node server, over WebSocket and SSE.
- `suite/rails.suite.test.ts` runs the cases against the Rails gem over ActionCable. The global
  setup starts the dummy Rails app on a free port.

`sh python/check.sh` runs the cases against the Python server, a Django project and a FastAPI app, over
WebSocket, SSE and Socket.IO (`suite/python/python.suite.ts`). It needs `uv`.

## Add a case

Each change to the protocol needs a new conformance case. Add it to `conformanceCases()`, and run
the suite against both servers.
