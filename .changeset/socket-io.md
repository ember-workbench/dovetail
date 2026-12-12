---
'@dovetail-ts/transport-socketio': minor
'@dovetail-ts/server': minor
---

Socket.IO support (ADR 0032). The new `@dovetail-ts/transport-socketio` package is the client
transport. The new entry `@dovetail-ts/server/socketio` serves the Node server on a namespace of
a Socket.IO server with `attachSocketIo(server, io)`. Set `maxHttpBufferSize` to
`minBufferSize(server)` or more: Socket.IO sends each frame as a JSON string. The copy CLI has the
item `transport-socketio`. The protocol does not change.
