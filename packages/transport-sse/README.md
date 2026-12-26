# @dovetail-ts/transport-sse

The SSE transport. The server frames arrive on one event stream (read with `parseSse` and
`readText` of `@ember-marquetry/sse`). Each client frame goes in its own POST, in order.

Part of [Dovetail](https://ember-workbench.dev/dovetail/).

```ts
import { SseTransport } from '@dovetail-ts/transport-sse'

const transport = new SseTransport({ url: 'https://example.com/dovetail/sse' })
await transport.open()
```

Options: `url`, `fetch`, `headers` and `limits`. `open()` resolves on the `open` event of the
stream. The POSTs go to `<url>`, with the connection id in the
`Dovetail-Connection` header, not in the URL. Give the `Authorization` header in `headers`: the
server needs the same header on the stream and on each POST. A failed POST or a stream that stops closes the
transport. A transport opens once and does not reconnect. `sendText(text)` sends a frame as it
is, for tests and proxies.
