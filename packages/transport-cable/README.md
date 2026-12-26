# @dovetail-ts/transport-cable

The Rails ActionCable transport. It talks to `Dovetail::Channel` of the `dovetail-rails` gem.

Part of [Dovetail](https://ember-workbench.dev/dovetail/).

```ts
import { CableTransport } from '@dovetail-ts/transport-cable'

const transport = new CableTransport({ url: 'wss://example.com/cable' })
await transport.open()
```

Options: `url` (the transport makes and owns a consumer) or `consumer` (a consumer of your
app, which the transport does not disconnect), `channel` (default `Dovetail::Channel`), `params`
and `limits`. Each frame is the string field `frame` of the cable data, with its number `seq`
(from 1): ActionCable runs the frames on a worker pool, and the channel runs them in the order of
`seq`. A disconnect closes the
transport, so ActionCable does not subscribe again by itself: the Connection makes a new
transport. `sendText(text)` sends a frame as it is, for tests and proxies.
