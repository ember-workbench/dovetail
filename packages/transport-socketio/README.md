# @dovetail-ts/transport-socketio

The Socket.IO transport (ADR 0032). It talks to a Dovetail server on a namespace of a Socket.IO
server: the Node server with `@dovetail-ts/server/socketio`, or the Django app with
`dovetail-django[socketio]`.

Part of [Dovetail](https://ember-workbench.dev/dovetail/). Not released yet.

```ts
import { Connection } from '@dovetail-ts/core'
import { SocketIoTransport } from '@dovetail-ts/transport-socketio'

const connection = new Connection({
  transport: () => new SocketIoTransport({ url: 'https://example.com' }),
  getToken: () => session.token,
})
```

| Option       |                                                                                                            |
| ------------ | ---------------------------------------------------------------------------------------------------------- |
| `url`        | The URL of the Socket.IO server. The transport makes a manager, with no reconnection of its own.           |
| `manager`    | A Socket.IO `Manager` of your app, to share one connection. The transport disconnects only its socket.     |
| `namespace`  | The namespace of the Dovetail server. Default `/dovetail`.                                                 |
| `path`       | The path of the Socket.IO endpoint, with `url`. Default `/socket.io`.                                      |
| `transports` | The Engine.IO transports, with `url`. Give `['websocket']` behind a load balancer with no sticky sessions. |
| `auth`       | The `auth` data of the handshake, for a middleware of your app. Dovetail sends its token in `hello`.       |
| `limits`     | The limits for the frames of the server.                                                                   |

- Each frame is the one string argument of the event `dovetail`, in both directions.
- The transport does not connect again by itself. The `Connection` of `@dovetail-ts/core` makes
  a new transport for each reconnect.
- Socket.IO has no close codes. The server sends `dovetail:close` with `{ code, reason }` before
  it closes, and `CloseInfo` has that code. A disconnect with no such event gives 1000 (the
  server or the client closed it) or 1006 (`wasClean: false`, the network dropped it).
- A frame that is not valid closes the transport with 1007.
- `sendText(text)` sends a frame as it is, for tests and proxies.
