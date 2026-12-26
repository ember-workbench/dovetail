# @dovetail-ts/server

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

- 9487481: Fixes in the Node server:

  - An `onError` hook that throws no longer stops the connection or makes an unhandled rejection.
  - `authorizeAwareness` must give an object. Another answer (`undefined`, `true`) refuses the state
    with `forbidden`. It sent a message that each client refused.
  - The hello timeout does not close a connection whose `authenticate` hook is still in work.
  - The rate limits stay correct when the clock of the host goes back.
  - `listen` rejects when the port is in use. The error ended the process.
  - The server ends the socket of an SSE client that does not read, 5 seconds after it closed the
    stream.
  - `pgListener` gives the error of a failed first `LISTEN` to each caller of the channel.

- @dovetail-ts/protocol@2.4.0

## 2.3.1

### Patch Changes

- @dovetail-ts/protocol@2.3.1

## 2.3.0

### Minor Changes

- f755bb5: A server with a bus sends a signal to a session on another server of the app as a `signal` bus
  message (ADR 0033). The server of the sender makes the checks, and the server of the target gives
  the signal only to a session of version 2 in the room. `PostgresServerBus` carries it with no
  change. Update all the servers of an app before you turn `signals` on.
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

### Minor Changes

- a53518b: `DocPersistence` gets an optional `compact(room, doc, merge)` (ADR 0029). `MemoryDocPersistence`
  and `PostgresDocPersistence` merge the updates of a document into one, and free their size. On
  Postgres, an append during the compaction stays, and of two compactions at one time, only one
  changes the document. `MemoryNotificationStore.list` now gives the next page when the `before`
  notification left the filter, as the Postgres store does. For a `limit` that is not a finite
  number, it now gives a page of 20, as the Postgres store does.

  The Ruby `Dovetail::MemoryNotificationStore` gets the same cursor rule. The Rails record store
  had it already, and has a spec for it now.

- a00a8c5: Server writes, a local cache and a tracked map (Kiln Tracker WI-27).

  - `@dovetail-ts/server`: `changeDoc(room, doc, engine, change)` and `writeDoc(room, doc, update)`
    change a document with the `server` origin. The server stores the update and relays it to the
    room and to the other servers.
  - `@dovetail-ts/crdt`: the `DocCache` interface and `MemoryDocCache`.
  - `@dovetail-ts/core`: `IndexedDBDocCache` and `openDocCacheDB`, in a database of its own
    (`dovetail-cache`). The database `dovetail` does not change. A `DocSession` with a `cache`
    applies the last snapshot before the sync.
  - `@dovetail-ts/ember`: `TrackedSharedMap`, and the `docCache` option of the service.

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

- The release workflow names the RubyGems.org account that owns a new gem (`rubygemsOwner` in `release-kit.json`, #8). Thus this release publishes the gems `dovetail` and `dovetail-rails` (1.0.0) on RubyGems.org for the first time. The npm packages have no change.
- @dovetail-ts/protocol@1.1.1

## 1.1.0

### Minor Changes

- dd2e5e3: The Node server takes a `bus` option, so an app can run more than one server process (ADR 0027). A `ServerBus` has `publish(message)` and `subscribe(listener)`, for example on Redis pub/sub or Postgres LISTEN/NOTIFY. It carries the feed ops, the doc updates and the awareness states of each room to the other servers. Give the same `docs` and `notifications` stores to each server. With a bus, each cursor has the id of the server (`c<seq>.<id>`), so a join with the cursor of another server gets `reset: true` and the client loads the room again. Without a bus, nothing changes. `MemoryServerBus` connects two servers in one test. The `dovetail-server` skill shows the option.
- 3eae8fd: The new entry `@dovetail-ts/server/postgres` has the stores and the bus on Postgres (ADR 0028): `PostgresDocPersistence`, `PostgresNotificationStore`, `PostgresServerBus` on LISTEN/NOTIFY (a large message goes through a table), `migrate(db)` and `POSTGRES_SCHEMA`. It has no runtime dependency: give it a `pg.Pool`, a `Pool` of `@neondatabase/serverless`, or PGlite. `pgListener(connect)` keeps a LISTEN on a client of its own, and connects again after a drop. The `dovetail-server` skill shows the setup.
- 3eae8fd: With a `bus`, each `POST /sse` sends its frame on the bus to the server of its stream (ADR 0028), so an SSE client works behind a load balancer with no sticky sessions, and on a Vercel Function. The frames keep their order. The bus carries the SHA-256 of the `Authorization` header, not the token. A POST gets 202 when the bus has the frame, and 503 when the bus fails. The server of the stream ends the stream when the digest is different. Without a bus, nothing changes. The server has two new members: `bus` and `sendFrame(frame)`. The new `nodeServer(server, { path })` gives the Node HTTP server of the routes, with the WebSocket upgrade, before it listens: a Vercel Function exports it. The `dovetail-server` skill tells how to run on Vercel.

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
