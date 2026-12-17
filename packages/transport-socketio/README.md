# @dovetail-ts/transport-socketio

The Socket.IO transport. It implements the `Transport` interface of `@dovetail-ts/protocol`.

Part of [Dovetail](https://ember-workbench.dev/dovetail/).

```ts
import { SocketIoTransport } from '@dovetail-ts/transport-socketio'

const transport = new SocketIoTransport({ url: 'https://example.com/dovetail/socket.io' })
await transport.open()
transport.onMessage(message => console.log(message))
transport.send({ type: 'hello', versions: [1], token })
```

Options: `url`, `options` (more Socket.IO client options, as `transports`, `auth`, `extraHeaders`
or `withCredentials`), `io` (default: `io` of `socket.io-client`) and `limits`. The origin of
`url` is the server, and its path is the `path` option of Socket.IO.

Each frame is the string argument of a `frame` event, both ways. Socket.IO has no close codes,
so a `close` event with `{ code, reason }` goes before a disconnect. A disconnect with no such
event closes the transport with the code 1006.

A transport opens once and does not reconnect: the Connection makes a new transport. The
transport sets `reconnection: false` and `forceNew: true`. A server frame that is not valid
closes the transport with the code 1007. A `close()` while the socket opens closes the socket
and rejects `open()`, so no socket stays open. `sendText(text)` sends a frame as it is, for tests
and proxies.

Use Socket.IO when your app has Socket.IO infrastructure, or when you need its fall back from
WebSocket to HTTP long-polling.
