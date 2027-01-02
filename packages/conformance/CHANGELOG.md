# @dovetail-ts/conformance

## 2.5.0

### Patch Changes

- Updated dependencies [7d98990]
- Updated dependencies [7d98990]
- Updated dependencies [7d98990]
- Updated dependencies [7d98990]
- Updated dependencies [7d98990]
- Updated dependencies [7d98990]
- Updated dependencies [7d98990]
- Updated dependencies [7d98990]
  - @dovetail-ts/protocol@2.5.0

## 2.4.0

### Minor Changes

- 77ac082: Socket.IO is a transport (ADR 0032). `@dovetail-ts/transport-socketio` is a new package with
  `SocketIoTransport`. `listen` and `nodeServer` of `@dovetail-ts/server` add the Socket.IO endpoint
  at `socket.io` under `path`; the `socketIo` option turns it off or gives Socket.IO server
  options. `attachSocketIo` adds the endpoint to your own Node HTTP server. The conformance suite
  runs each case against the Node server over Socket.IO, on WebSocket and on HTTP long-polling.

  The conformance suite also runs each case against the Rails gem over WebSocket and over SSE: the
  `dovetail-rails` gem has `Dovetail::Rails.app`, with the `/ws`, `/sse` and `/notifications` routes
  of the Node server.

  The conformance suite has a run against the Python packages (`sh python/check.sh`): the server of
  `dovetail-sync` and a Django project with `dovetail-django`, over WebSocket, SSE and Socket.IO.

### Patch Changes

- @dovetail-ts/protocol@2.4.0

## 2.3.1

### Patch Changes

- @dovetail-ts/protocol@2.3.1

## 2.3.0

### Minor Changes

- f755bb5: Add the `signal` frame (protocol version 2, ADR 0033). A server speaks version 2 only with the
  new `signals` option, and relays a signal to one peer in the same room. The new `iceServers`
  option puts STUN and TURN servers in `welcome`, and `turnCredentials` makes TURN REST
  credentials. `Connection` gets `signal`, `canSignal` and `iceServers`. The conformance package
  gets `signalCases()`.

### Patch Changes

- Updated dependencies [f755bb5]
  - @dovetail-ts/protocol@2.3.0

## 2.2.0

### Patch Changes

- @dovetail-ts/protocol@2.2.0

## 2.1.0

### Patch Changes

- @dovetail-ts/protocol@2.1.0

## 2.0.1

### Patch Changes

- @dovetail-ts/protocol@2.0.1

## 2.0.0

### Patch Changes

- @dovetail-ts/protocol@2.0.0

## 1.1.2

### Patch Changes

- cd78b04: The homepage and the docs links are now on https://ember-workbench.dev/.
- Updated dependencies [cd78b04]
  - @dovetail-ts/protocol@1.1.2

## 1.1.1

### Patch Changes

- @dovetail-ts/protocol@1.1.1

## 1.1.0

### Patch Changes

- @dovetail-ts/protocol@1.1.0

## 1.0.1

### Patch Changes

- 21b3dbf: Publish through OIDC trusted publishing only, with the Ember Workbench release kit. Each version from this release on has npm provenance.
- Updated dependencies [21b3dbf]
  - @dovetail-ts/protocol@1.0.1

## 1.0.0

### Major Changes

- 480744b: First release of Dovetail: real-time and offline sync for Ember.

  - `@dovetail-ts/core`: the connection life cycle, live store subscriptions, the optimistic ledger with rebase and rollback, the offline write queue in IndexedDB with a leader tab and dead letters, `DocSession` and `PresenceRoom`.
  - `@dovetail-ts/warp-drive`: the store feed into WarpDrive.
  - `@dovetail-ts/crdt`, `crdt-yjs`, `crdt-loro` and `crdt-automerge`: one `DocEngine` interface with three engines.
  - `@dovetail-ts/tiptap`: co-editing in Tiptap 3 with carets, per-user undo, versions and comment threads.
  - `@dovetail-ts/ember`, `notifications` and `inspector`: presence and status components, the inbox, toasts and activity feeds, and a dev panel.
  - `@dovetail-ts/server`, the transports (`transport-ws`, `transport-sse`, `transport-cable`) and `conformance`: a Node server and one wire protocol that the Rails gems also pass.
  - Adapters for Hocuspocus, Liveblocks, PartyKit and Supabase, and integrations for Switchyard, Millwork, Benchdog and Lattice. The Neon adapter is not in 1.0: it waits for a stable Neon Realtime client (1.1).

### Patch Changes

- Updated dependencies [480744b]
  - @dovetail-ts/protocol@1.0.0
