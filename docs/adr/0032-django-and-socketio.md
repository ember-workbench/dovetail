# 0032: Django and Socket.IO

Status: accepted (2026-12-12)

## Context

Dovetail has two servers (the Node server and the Rails gems) and three transports (WebSocket,
SSE and ActionCable). Decisions 3 and 4 of the plan record this. The maintainer asked for two
more:

- **Django.** A Django app cannot use Dovetail today. It must run a Node server next to it, and
  a model save cannot send a feed.
- **Socket.IO.** Many apps already run a Socket.IO server. Socket.IO also falls back to HTTP long
  polling when a proxy stops WebSockets.

A Django app does real-time work with Django Channels. Channels gives an ASGI WebSocket consumer
and a channel layer: a pub/sub between the processes of the app, usually on Redis. The channel
layer does the job of the ActionCable pub/sub in Rails (ADR 0012).

These facts come from the package source, read on 2026-12-12:

| Fact                                                                                                                                                   | Source                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------ |
| A Socket.IO server refuses a packet over 1,000,000 bytes by default (`maxHttpBufferSize`). Dovetail allows a frame of 1 MiB (1,048,576 bytes).         | `engine.io` 6.6.13, `build/server.js`                  |
| python-socketio has the same default (`max_http_buffer_size`).                                                                                         | `python-engineio` 4.15.3, `base_server.py`             |
| Socket.IO encodes each event argument with `JSON.stringify`. Each `"` and `\` of a string argument becomes two bytes.                                  | `socket.io-parser` 4.2.7, `build/cjs/index.js`         |
| A Socket.IO client gives a disconnect reason, not a close code.                                                                                        | `socket.io-client` 4.8.4, `DisconnectReason`           |
| A Channels group name has only ASCII letters, digits, `-`, `_` and `.`, and is shorter than 100 characters. `note:1` is not a valid group name.        | `channels` 4.3.2, `layers.py`                          |
| A Channels consumer handles its messages one at a time, in order.                                                                                      | `channels` 4.3.2, `utils.await_many_dispatch`          |
| `channels_redis` drops a group message for a channel that is over its `capacity` (default 100). It only logs the drop.                                 | `channels_redis` 4.3.0, `core.py`                      |
| `channels_redis` orders the messages of a channel by the clock of the sender, with a random prefix. Two messages with the same time can change places. | `channels_redis` 4.3.0, `core.py` and `serializers.py` |
| A group membership in `channels_redis` expires after `group_expiry` (default 86,400 s).                                                                | `channels_redis` 4.3.0, `core.py`                      |
| `channels` 4.3 needs Django 4.2 or later.                                                                                                              | `channels` 4.3.2, package metadata                     |
| The PyPI name `dovetail` belongs to another project. The names `dovetail-sync` and `dovetail-django` are free.                                         | pypi.org                                               |

## Decisions

### The protocol does not change

The protocol stays at version 1. Each new transport moves the frames and does not change them
(ADR 0001). The Django server passes the same conformance suite as the Node server and the Rails
gem, with the same fixture hooks.

### Socket.IO is a transport

- Each frame is one Socket.IO event `dovetail` with one string argument, in both directions. The
  default namespace is `/dovetail`.
- Dovetail does not use the acks, the rooms or the connection state recovery of Socket.IO. The
  protocol has its own requests and answers (`id` and `ref`), its own rooms and its own resume
  (`join` with `since`). The token goes in `hello`, as on each other transport.
- Socket.IO has no close codes. Before the server closes a connection, it sends the event
  `dovetail:close` with `{ code, reason }`. Then it disconnects the socket. The client gives that
  code in `CloseInfo`. With no `dovetail:close`, the client gives 1000 for a disconnect by the
  server or the client. It gives 1006 (`wasClean: false`) for each other reason.
- A packet must hold the largest frame after the JSON escape. The Node entry and the Python
  adapter refuse to attach when the buffer limit is less than `2 × maxMessageBytes + 4096`. The
  error gives the value to set.
- A frame that is not a string gets an `error` with the code `invalid-message`.
- The spike of M11 showed that `dovetail:close` comes before the disconnect, on WebSocket and on
  long polling. The bytes that wait are the packets in `socket.conn.writeBuffer` of Engine.IO and
  the `bufferedAmount` of its WebSocket. A frame over the buffer limit closes the connection
  (`transport close`).

### The Node server gets the entry `@dovetail-ts/server/socketio`

- `attachSocketIo(server, io, { namespace })` puts each socket of the namespace in a `TextSocket`.
  It gives the socket to `server.accept()`, as the WebSocket and SSE routes do. It returns a
  function that stops it.
- The entry name is `socketio`, with no dot, as the package `transport-socketio`. The test alias
  of the shared `vitest.config.ts` does not match a dot in an entry name.
- The entry has no runtime dependency. It takes a structural type of the Socket.IO server, as
  `@dovetail-ts/server/postgres` takes `PgQueryable` (ADR 0028). `socket.io` is a dev dependency
  of the server package, for the tests.
- The bus of ADR 0027 works with each transport. Socket.IO with long polling needs sticky
  sessions. Behind a load balancer with no sticky sessions, the client sets
  `transports: ['websocket']`. ADR 0027 gives the same rule for SSE.

### A new client package: `@dovetail-ts/transport-socketio`

- `new SocketIoTransport({ url, namespace, path, transports, manager, limits })`. The transport
  makes its socket with `reconnection: false` and `autoConnect: false`. The `Connection` of core
  makes a new transport for each reconnect (ADR 0011).
- A host can give its own Socket.IO `Manager`, to share one connection with its other
  namespaces. The transport then does not close the manager, as `CableTransport` does not
  disconnect a consumer of the app.
- `open()` resolves on `connect` and rejects on `connect_error`. The transport calls
  `parseMessage` on each frame. It closes with 1007 on a frame that is not valid, as the other
  transports do.
- The package depends on `@dovetail-ts/protocol` and `socket.io-client`. The copy CLI gets the
  item `transport-socketio`.

### Python: two packages, as the two gems

- `python/dovetail-sync` (PyPI `dovetail-sync`, import `dovetail_sync`) is the port of the
  `dovetail` gem: `parse`, `Server`, `Session`, the memory stores, `MemoryFeedLog`, `LocalFanout`
  and the notification endpoints as plain functions. It imports no web framework.
- `dovetail-sync[socketio]` adds `dovetail_sync.socketio`: the adapter for a python-socketio
  `AsyncServer`.
- `python/dovetail-django` (PyPI `dovetail-django`, import `dovetail_django`) is the port of
  `dovetail-rails`.
- The core uses asyncio. A hook can be a plain function or an `async def` function. Django runs a
  plain hook through `sync_to_async`, so the hook can use the ORM.
- Each session sends its frames through one queue, in order. Thus a relay cannot go before the
  `ack` of a join, on each transport.
- The packages need Python 3.11 or later and Django 4.2 or later (the floor of Channels), as
  `scribe-django`.

### Django: a Channels consumer, and Socket.IO as an extra

- `DovetailConsumer` is an `AsyncWebsocketConsumer`. Each text frame is one protocol frame, so
  the client uses `@dovetail-ts/transport-ws` with no change. The guide routes it at
  `ws/dovetail/`.
- A consumer handles its messages in order, so it needs no frame numbers. The Rails channel
  needs them (ADR 0024).
- `dovetail-django[socketio]` adds `dovetail_django.socketio.application(app)`. It puts a
  python-socketio ASGI app around the ASGI app of the host. It uses the same server, fanout and
  stores as the consumer.
- The setting `DOVETAIL` gives the options of the server: an object or a dotted path for each
  hook, as the `SCRIBE` setting of `scribe-django`.
- `dovetail_django.urls` has the notification endpoints of ADR 0012: `GET notifications/` and
  `POST notifications/read-all`.
- The model decorators `@broadcasts` and `@notifies` do the job of `broadcasts_dovetail` and
  `notifies_dovetail`. They send after the commit (`transaction.on_commit`). `@broadcasts` needs
  an allowlist of `attributes` or a `document` function, as the Rails macro does.
- A queryset `update()` or `bulk_create()` sends no model signal, so it sends no feed. The Rails
  gem has the same limit with `update_all`.
- One awareness sweep runs as an asyncio task in each ASGI process, as the sweeper of the Rails
  gem.
- Django has no generator. The guide gives the settings, `asgi.py` and the routes. `migrate`
  makes the tables.

### Django: the fanout, the feed log and the stores

- `ChannelLayerFanout` is the one fanout of a Django app, for the consumer and for Socket.IO. So
  the members of a room get each relay on both transports, in each process.
- The group of a room is `dovetail.` and the first 40 hex characters of the SHA-256 of the room.
- A Socket.IO session gets its own channel (`new_channel()`) and a task that reads it.
- The `ack` of a join goes after `group_add` resolves. Thus a new member gets each relay after
  its `ack`. The Rails race of ADR 0012 does not occur.
- Each relay has a sequence number for its room in its sender process. A session keeps a relay
  that comes early, until the relays before it come, as the Rails channel does with frames
  (ADR 0024).
- The first relay of a sender after a join sets the start for that sender. A later relay with a
  lower number goes to the client at once, because it came out of order.
- A sender process keeps the numbers of 10,000 rooms. When it forgets a room, the next relay of
  that room starts a new stream, with a new stream id.
- When a missing relay does not come in 2 s, or more than 256 relays wait, the session closes
  with 1013. The client connects again and joins with `since`. The feed log replays the lost ops
  or gives `reset: true`, and the doc sync gives the lost updates.
- The session adds its groups again at each awareness sweep, so a membership does not expire.
  `ChannelLayerFanout(refresh_every=…)` makes these adds less frequent, for a large app on Redis.
- `CacheFeedLog` is the port of the Rails `CacheFeedLog` on the Django cache. The cache must have
  an atomic `incr`: Redis or Memcached. The database cache and `LocMemCache` do not give one
  across processes, so the server warns at the start with another backend.
- `ModelNotificationStore` keeps the notifications in the table of the model `Notification`, as
  `RecordNotificationStore` does.
- `ModelDocPersistence` keeps the doc updates in a table, with the size of each document in its
  row, as the Postgres store of ADR 0028. A `select_for_update` of that row keeps two appends to
  one document apart. The Rails gem has no such store yet.

### Tests and the gate

- `pnpm conformance` runs the cases against the Node server over Socket.IO. It runs them against
  the Django app over WebSocket and over Socket.IO.
- The global setup starts the Django app of `python/dovetail-django/conformance/` with `uv run`
  and Daphne, on a free port, as it starts the Rails app.
- The conformance app uses `InMemoryChannelLayer` and `LocMemCache`. A test on `channels_redis`
  with two processes runs only when `DOVETAIL_REDIS_URL` is set, because CI has no Redis service.
- The pytest tests of the fanout cover the loss, the order and the expiry rules on a fake
  channel layer.
- A new gate step `python` runs `uv run pytest` in each package of `python/`
  (`scripts/python-check.sh`), after the `ruby` step. CI installs uv.

### Notes from the build (M12 and M13)

- The core closes a session with 1013 `too slow` when its queue holds more than
  `max_buffered_bytes` (8 MiB). It drops the frames in the queue.
- During a join, the core keeps the relays of the room back until it sends the `ack` and the
  replay of the feed. This is stronger than `LocalFanout` of the gem.
- `authorize` allows an action only when it returns `True`. A plain function or an `async def`
  function can be each hook, store and fanout.
- The Django Socket.IO adapter has its own `attach`. It gives each socket a channel of the layer
  and a task that reads it. It uses `SocketIoSink` and `min_buffer_size` of `dovetail-sync`.
- The notification views have no CSRF check (`csrf_exempt`). The client sends a bearer token,
  not a cookie.
- The keys of `CacheFeedLog` hold the SHA-256 of the room. Memcached refuses a key with a space
  or a key over 250 characters.
- The conformance suite starts one Django app for each of its three runs: WebSocket, Socket.IO
  on WebSocket and Socket.IO on long polling. The cases use fixed notification ids, and a second
  notification with the same id for one user is refused.
- The hooks of the conformance app are plain functions, so they run through `sync_to_async`. The
  app prints the traceback of each hook error (`ON_ERROR`).

## Alternatives

- **One Python package with a copied core** (Scribe ADR 0070). Scribe copied its core because a
  third package needed a change to its gate script. Dovetail has no Python step yet, so the new
  script lists both packages. Two packages keep the layout of the gems. A later FastAPI package
  can use `dovetail-sync` with no copy.
- **Socket.IO only in Django, with no Channels.** Then a Django app needs a python-socketio Redis
  manager, and the client cannot use the WebSocket transport. Most Django real-time apps already
  run Channels.
- **The rooms of Socket.IO as the Django fanout.** Then an app with both transports has two
  fanouts, and the members of one room do not see each other. One channel layer serves both.
- **A Socket.IO bus for the Node server** (`serverSideEmit` on the Socket.IO Redis adapter). An
  app with that adapter then gets a bus with no more set-up. The bus must keep the order rule of
  ADR 0028, and that needs a test on Redis. It can come later, in its own ADR.
- **Frames as Socket.IO objects, not strings.** This removes the JSON escape. But Socket.IO then
  parses the JSON before `parseMessage` checks the size and the depth of the frame.
- **Frames as binary attachments.** A WebSocket then sends no escape. But long polling sends
  binary as base64 (a third larger), and the client must encode each frame as UTF-8.
- **The token in the Socket.IO `auth` handshake.** This changes the protocol for one transport.
  `hello` carries the token on each transport.
- **The room name as the Channels group.** `note:1` is not a valid group name, and a room name
  can have 256 characters.

## Consequences

- Decision 3 of the plan gets Socket.IO, and decision 4 gets the Django server. The packages
  table gets `@dovetail-ts/transport-socketio`, `dovetail-sync` and `dovetail-django`.
- `docs/protocol.md` names three servers. The conformance README gets the Django fixture.
- The maintainer changes these shared files: the root `tsconfig.json` (a reference for the new
  package), `pnpm-lock.yaml`, `scripts/gate.mjs` and its test, a new `scripts/python-check.sh`,
  `.github/workflows/ci.yml` (uv), `release-kit.json` (`pypi`) and `docs/gate.md`.
- A Socket.IO host must raise `maxHttpBufferSize` above its default.
- A Django app on more than one process needs `channels_redis` and a Redis or Memcached cache.
- A lost relay costs a reconnect and a replay of the rooms of the session. A large burst of
  relays can cause more reconnects. The host can raise the `capacity` of `channels_redis`.
- Two processes can send the ops of one room in a different order. The members can then keep a
  different version of a record until its next change. ADR 0027 tells the same for the Node bus.
- The Python packages release from `release.yml` with PyPI trusted publishing, as
  `scribe-django` does.

## Agreement

The maintainer agreed to this ADR on 2026-12-12, with each proposal of the questions in the plan
(section "Django and Socket.IO"). The agents of M11 and M12 change the shared files.
