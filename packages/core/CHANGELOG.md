# @dovetail-ts/core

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
  - @dovetail-ts/crdt@2.5.0

## 2.4.0

### Patch Changes

- 5c4cc21: Fixes in the client core:

  - A connection whose server sends no welcome reconnects after `ackTimeout`. It stayed in
    `connecting`.
  - A write that the queue cannot store (for example, with a full disk) rolls back. The change stayed
    in the store, and never went to the server.
  - `DocSession` sends an offline edit that its storage could not keep. It said `synced`, but the
    server did not have the edit.
  - `DocSession` does not join the room when `destroy()` comes during `start()`.
  - A new tab takes the answers that come while it reads the queue. Its change stayed pending.
  - After two resets of a room, the answer of an older `reload` does not replace the answer of a newer
    one.
  - After two resets of a room, each feed op goes to the store, also when one `reload` fails.
  - An exception of an `onChange` listener of the sync client goes to `console.error`. It stopped the
    sends. An exception of a late `onJoin` listener goes to `onError`.
  - When a transport cannot send, the request fails with a `NetworkError`, so the client tries again.

- @dovetail-ts/crdt@2.4.0
  - @dovetail-ts/protocol@2.4.0

## 2.3.1

### Patch Changes

- @dovetail-ts/crdt@2.3.1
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
  - @dovetail-ts/crdt@2.3.0

## 2.2.0

### Patch Changes

- @dovetail-ts/crdt@2.2.0
  - @dovetail-ts/protocol@2.2.0

## 2.1.0

### Minor Changes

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

- Updated dependencies [a00a8c5]
  - @dovetail-ts/crdt@2.1.0
  - @dovetail-ts/protocol@2.1.0

## 2.0.1

### Patch Changes

- @dovetail-ts/crdt@2.0.1
  - @dovetail-ts/protocol@2.0.1

## 2.0.0

### Patch Changes

- Updated dependencies [08954be]
- Updated dependencies [08954be]
  - @dovetail-ts/crdt@2.0.0
  - @dovetail-ts/protocol@2.0.0

## 1.1.2

### Patch Changes

- cd78b04: The homepage and the docs links are now on https://ember-workbench.dev/.
- Updated dependencies [cd78b04]
  - @dovetail-ts/crdt@1.1.2
  - @dovetail-ts/protocol@1.1.2

## 1.1.1

### Patch Changes

- @dovetail-ts/crdt@1.1.1
  - @dovetail-ts/protocol@1.1.1

## 1.1.0

### Patch Changes

- 26bccab: Accept Switchyard 0.8 and Harnessed 0.11. An app on these versions now gets one copy of each.

  - `@dovetail-ts/core` accepts `@switchyard-ts/core` at `>=0.5.0 <0.9.0`. Before, it accepted only `0.5.0`.
  - `@dovetail-ts/inspector` accepts `@switchyard-ts/core`, `@switchyard-ts/ember` and `@switchyard-ts/graph` at `>=0.5.0 <0.9.0`. Before, it accepted only `0.5.0`.
  - `@dovetail-ts/test-support` accepts `@harnessed-ts/core`, `@harnessed-ts/dom` and `@harnessed-ts/should` at `^0.10.0 || ^0.11.0`.

  The ranges keep the old versions, so an app on Switchyard 0.5 or Harnessed 0.10 continues to work. The code needs no change. The maintainer can change the ranges to accept only the new versions.

- @dovetail-ts/crdt@1.1.0
  - @dovetail-ts/protocol@1.1.0

## 1.0.1

### Patch Changes

- 21b3dbf: Publish through OIDC trusted publishing only, with the Ember Workbench release kit. Each version from this release on has npm provenance.
- Updated dependencies [21b3dbf]
  - @dovetail-ts/crdt@1.0.1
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
  - @dovetail-ts/crdt@1.0.0
  - @dovetail-ts/protocol@1.0.0
