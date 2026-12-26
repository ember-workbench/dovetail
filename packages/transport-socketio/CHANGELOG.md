# @dovetail-ts/transport-socketio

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
