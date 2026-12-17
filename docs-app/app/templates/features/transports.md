# Transports: WebSocket, SSE, Socket.IO and ActionCable

A transport moves protocol messages between the client and the server. It does not change them.
Each transport implements the `Transport` interface of `@dovetail-ts/protocol`, and calls
`parseMessage` on each frame that it gets. So a frame that is not valid never gets to the client
code.

## Pick a transport

| Package                           | Class                  | Server                                                    |
| --------------------------------- | ---------------------- | --------------------------------------------------------- |
| `@dovetail-ts/transport-ws`       | `WebSocketTransport`   | The `/ws` route of each server.                           |
| `@dovetail-ts/transport-sse`      | `SseTransport`         | The `/sse` routes of each server.                         |
| `@dovetail-ts/transport-socketio` | `SocketIoTransport`    | The `/socket.io` route of Node, of Django and of FastAPI. |
| `@dovetail-ts/transport-cable`    | `CableTransport`       | `Dovetail::Channel` of the Rails gem.                     |
| `@dovetail-ts/partykit`           | `PartySocketTransport` | A PartyKit party that runs the server core.               |

Give the `Connection` (or the Ember service) a factory that makes a new transport:

```ts
transport: () => new WebSocketTransport({ url: 'wss://example.com/dovetail/ws' })
```

A transport opens one time and does not reconnect: the connection makes a new transport for each
attempt. A `close()` of a `WebSocketTransport`, a `SocketIoTransport` or a `PartySocketTransport`
while its socket opens closes the socket and rejects `open()`.

## WebSocket

```ts
import { WebSocketTransport } from '@dovetail-ts/transport-ws'

const transport = new WebSocketTransport({ url: 'wss://example.com/dovetail/ws' })
```

- Options: `url`, `protocols`, `WebSocket` (default: the global one) and `limits`.
- A server frame that is not valid closes the transport with the code 1007. A browser socket
  takes only the close codes 1000 and 3000 to 4999, so the client sends 4007 on the wire. Its
  `CloseInfo` still has 1007.

## SSE

```ts
import { SseTransport } from '@dovetail-ts/transport-sse'

const transport = new SseTransport({
  url: 'https://example.com/dovetail/sse',
  headers: { Authorization: `Bearer ${session.token}` },
})
```

- The server frames arrive on one event stream. Each client frame goes in its own POST, in order.
- Options: `url`, `fetch`, `headers` and `limits`.
- `open()` resolves on the `open` event of the stream. That event has a connection id, which is a
  secret. Each POST goes to `<url>`, with the id in the `Dovetail-Connection` header, so the id
  does not go into the access logs.
- Give the `Authorization` header in `headers`. The server needs the same header on the stream
  and on each POST, and refuses a POST with another header (403).
- A failed POST or a stream that stops closes the transport.

Use SSE when a proxy or a host blocks WebSockets.

## Socket.IO

```ts
import { SocketIoTransport } from '@dovetail-ts/transport-socketio'

const transport = new SocketIoTransport({ url: 'https://example.com/dovetail/socket.io' })
```

- The origin of `url` is the server. The path of `url` is the `path` option of Socket.IO.
- Options: `url`, `options`, `io` (default: `io` of `socket.io-client`) and `limits`.
- `options` takes more Socket.IO client options, as `transports`, `auth`, `extraHeaders` or
  `withCredentials`. The transport sets `reconnection: false` and `forceNew: true`.
- Each frame is the string argument of a `frame` event, both ways.
- Socket.IO has no close codes. A `close` event with `{ code, reason }` goes before a
  disconnect. A disconnect with no such event closes the transport with the code 1006.
- A server frame that is not valid closes the transport with the code 1007.

Use Socket.IO when your app has Socket.IO infrastructure. Use it also for its fall back from
WebSocket to HTTP long-polling: give `options: { transports: ['polling'] }` for long-polling
alone.

## ActionCable

```ts
import { CableTransport } from '@dovetail-ts/transport-cable'

const transport = new CableTransport({ url: 'wss://example.com/cable' })
```

- Options: `url` (the transport makes and owns a consumer) or `consumer` (a consumer of your app,
  which the transport does not disconnect), `channel` (default `Dovetail::Channel`), `params` and
  `limits`.
- Each frame is the string field `frame` of the cable data, both ways.
- A disconnect closes the transport, so ActionCable does not subscribe again by itself.

Read [Rails](../servers/rails.md) for the server side.

## Limits and tests

`limits` makes the limits of `parseMessage` smaller: `maxMessageBytes` (1 MiB), `maxNameLength`
(256), `maxOps` (1000) and `maxDepth` (32).

Each transport has `sendText(text)`, which sends a frame as it is. Use it for tests and proxies. In tests, use the in-page transports of `inPageServer()` or `FakeHub`: read
[Test support](../testing/test-support.md).
