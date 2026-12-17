# 0032: Each server speaks each transport, with Socket.IO and a Django server

Status: accepted (2026-12-11)

## Context

Decision 3 of the plan gives three transports: WebSocket, SSE and ActionCable. But each server
speaks only some of them. The Node server speaks WebSocket and SSE. The Rails gem speaks
ActionCable only. So the transport of an app decides its server, and the server decides its
transport.

A new Ember Workbench tool (Mortise, a file drop with a QR code and a PIN) needs Dovetail on
Rails, Django and Node. Dovetail has no Django server.

The maintainer decided on 2026-12-11:

- Each Dovetail server speaks each transport.
- Socket.IO is a new transport.
- Dovetail gets a Django server.

## Decision

**The matrix.** Each server speaks WebSocket, SSE and Socket.IO. ActionCable is a protocol of
Rails, so only the Rails gem speaks it.

| Transport   | Node | Rails | Django |
| ----------- | ---- | ----- | ------ |
| WebSocket   | yes  | yes   | yes    |
| SSE         | yes  | yes   | yes    |
| Socket.IO   | yes  | yes   | yes    |
| ActionCable | no   | yes   | no     |

**One protocol.** The wire protocol does not change, and its version stays 1. A transport moves
text frames and does not change them (ADR 0001). The conformance suite runs each case against
each cell of the matrix.

**The WebSocket and SSE wires are the wires of the Node server.** The Rails gem and the Django
server use the same routes and the same rules (ADR 0012, ADR 0024): `GET /ws`, `GET /sse` and
`POST /sse` with the `Dovetail-Connection` header. So `@dovetail-ts/transport-ws` and
`@dovetail-ts/transport-sse` work against each server, and they do not change.

**The Socket.IO wire.**

- The endpoint is `socket.io` under the path of the routes, on the default namespace.
- Each frame is the string argument of a `frame` event, both ways. This is the same shape as
  the `frame` field of ActionCable.
- Socket.IO has no close codes. The side that closes sends a `close` event with
  `{ code, reason }`, and then it disconnects. A disconnect with no `close` event has the code 1006.
- A frame that is not a string gets an `invalid-message` error, as a binary WebSocket frame.
- The server sets the largest packet of Engine.IO to `maxMessageBytes`. Engine.IO closes a
  connection that sends a larger packet.
- A new connection over `maxConnections` gets a connect error.
- The server does not serve the Socket.IO client file.
- The client sets `reconnection: false`, because the Connection of `@dovetail-ts/core` makes a
  new transport for each attempt.

**The Node server.** `attachSocketIo(http, server, options)` adds the endpoint to a Node HTTP
server. `listen` and `nodeServer` call it. Their `socketIo` option takes `false` (no endpoint) or
Socket.IO server options, as `cors`. `socket.io` is a dependency of `@dovetail-ts/server`.

**The client.** `@dovetail-ts/transport-socketio` has `SocketIoTransport`. `socket.io-client` is
its dependency, so an app that does not install the package does not load Socket.IO.

**The Rails gem.** `Dovetail::Rails.app` is one Rack app with the routes of the Node server:
`/ws`, `/sse` and `/notifications`. A host mounts it at a path, as `/dovetail`.

- The app takes the socket of a request with `rack.hijack`. One reactor thread (on nio4r) reads
  and writes each socket. `websocket-driver` speaks the WebSocket protocol. ActionCable needs
  both gems, so the gem gets no new gem.
- The reactor thread never runs a hook. The frames run on a fixed pool of worker threads, in the
  executor of the Rails app. The frames of one connection run in order.
- A session of these endpoints is a member of a room through the pubsub of ActionCable, as a
  session of the channel. `CableFanout` subscribes it. The frame of the join waits for the
  pubsub adapter to confirm the subscription, so the `ack` goes out when the stream is live, and
  before the next frame of the session runs.
- With a pubsub adapter that reaches each process, each `POST /sse` goes through the pubsub to
  the process of its stream, as with the bus of the Node server (ADR 0028).
- `websocket-driver` refuses the close code 1013. The gem writes that close frame itself.
- The endpoints have four limits: `max_connections`, `max_buffered_bytes`, `ping_ms` and
  `hello_timeout_ms`. The Ruby server core has no frame rate limit, so these endpoints have none.

**The Django server.** Two Python packages, in `python/`:

- `dovetail-sync` is a port of the server core, on asyncio, with no dependency on a framework.
  `DovetailASGI` is one ASGI app with the routes of the Node server: `/ws`, `/sse`, `/socket.io`
  and `/notifications`. The Socket.IO endpoint is on `python-socketio` (the `socketio` extra).
- `dovetail-django` reads the hooks from `settings.DOVETAIL` and wraps the ASGI app of a
  project. A sync hook runs in a thread, so it can use the ORM. The package has
  `ModelNotificationStore` (the ORM), `CacheFeedLog` (the cache), the `broadcasts` and
  `notifies` model decorators, and `publish`, `remove` and `notify` for sync code.
- With more than one process, a session is a member of a room through the channel layer of
  Django Channels (`ChannelLayerFanout`). Each process listens to one channel. The same layer
  carries each `POST /sse` to the process of its stream. Django Channels is an optional
  dependency (the `channels` extra).
- The names on PyPI are `dovetail-sync` and `dovetail-django`, because `dovetail` is taken.
- An ASGI server (as Uvicorn) pings each WebSocket. So `ping_ms` is only the Socket.IO ping.

**The FastAPI package.** `dovetail-fastapi` is one middleware, `DovetailMiddleware`, in
`python/dovetail-fastapi`.

- It wraps the app with `DovetailASGI`. A mount is not used, because Starlette does not send
  the lifespan to a mounted app, and its `path` scope changed between versions.
- `DovetailASGI` gives the lifespan to the app that it wraps. So the middleware stops the hub
  at the shutdown of the app.
- It has no stores and no settings. A FastAPI app has no ORM and no cache to build them on.
- It runs the conformance cases with the hooks of the `dovetail-sync` fixture.

**The relay.** `dovetail_fastapi.relay.create_relay` makes a FastAPI app that holds the
connections for an app that cannot, as a Django project on a WSGI server.

- The relay sends each `authorize` and each `write` to the app, as a POST. The app sends
  `publish`, `remove` and `notify` to private routes of the relay. One secret guards the two
  directions.
- The app signs a token for the user (HMAC-SHA256, in `dovetail_sync.relay`). The relay checks
  it with the secret, so a connect makes no request to the app. The format is not JWT: the two
  ends are Dovetail code, and a JWT library is a dependency for the app.
- The relay keeps each answer of `authorize` for 30 seconds. A doc update needs the write
  right, so without this each key press of a co-edit is a request to the app.
- A failure of the app is an error to the client, not a reject. A reject removes the write
  from the offline queue of the client.
- `dovetail_sync.relay` uses only the standard library, so the app installs no web framework.
- The relay is one process, with its stores in memory. A shared store is later work.
- The conformance suite runs each case against a relay with a WSGI app behind it.

**The relay mode of the Django package.** `settings.DOVETAIL["RELAY"]` names a relay, and
`dovetail_django.relay` has the Django side.

- Its URL module has the hook routes. They call the hooks of the settings, so a project keeps
  one set of hooks for the two modes. A hook gets the user as the dict of the token.
- `publish`, `remove`, `notify` and the model decorators send through the relay. The code of a
  project does not change when it moves between the modes.
- Without an `AUTHORIZE` hook, the route refuses. In a process the server allows and warns, but
  the relay cannot see that a hook is absent.
- The decorators send with `on_commit(robust=True)`. A send that fails does not fail the request
  of a save that is in the database.
- The relay keeps the notifications in its memory. A store that the relay reads from the
  project is later work.
- The conformance suite runs each case against a relay with the Django project on a WSGI
  server behind it.

**The order of the work.**

1. Socket.IO on the Node server, and the client transport.
2. WebSocket and SSE on the Rails gem.
3. The Django server, with WebSocket, SSE and Socket.IO.
4. Socket.IO on the Rails gem. Ruby has no maintained Socket.IO server, so this part needs its
   own decision: a server in the gem, or a Node process that connects Socket.IO to Rails.

## Consequences

- Decision 3 and decision 4 of the plan change. The plan records the change.
- A HTTP long-polling session of Socket.IO must go to one server process. An app with more than
  one process needs sticky sessions for long-polling, or `transports: ['websocket']`. The bus of
  ADR 0027 carries the rooms between the processes, as for WebSocket.
- The lockfile gets `socket.io` and `socket.io-client`. The root `tsconfig.json` gets the new
  package. These are shared files (CLAUDE.md); the maintainer asked for this work.
- `sh python/check.sh` runs the checks of the Python packages: Ruff, pytest, and the conformance
  suite against the Python server and a Django project. It needs `uv`. The gate does not run it
  yet: a `python` step needs changes to the shared files `scripts/gate.mjs`, `package.json` and
  `.github/workflows/ci.yml`, and the maintainer makes that decision.
- A channel layer drops the messages above the capacity of a channel. `dovetail-django` warns at
  the start when the capacity is below 1000.
