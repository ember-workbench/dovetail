# @dovetail-ts/transport-ws

The WebSocket transport. It implements the `Transport` interface of `@dovetail-ts/protocol`.

Part of [Dovetail](https://ember-workbench.dev/dovetail/).

```ts
import { WebSocketTransport } from '@dovetail-ts/transport-ws'

const transport = new WebSocketTransport({ url: 'wss://example.com/dovetail/ws' })
await transport.open()
transport.onMessage(message => console.log(message))
transport.send({ type: 'hello', versions: [1], token })
```

Options: `url`, `protocols`, `WebSocket` (default: the global one) and `limits`. A transport
opens once and does not reconnect: the Connection makes a new transport. A server frame that
is not valid closes the transport with the code 1007. A `close()` while the socket opens closes
the socket and rejects `open()`, so no socket stays open. `sendText(text)` sends a frame as it is,
for tests and proxies.
