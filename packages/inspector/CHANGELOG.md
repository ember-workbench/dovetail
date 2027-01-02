# @dovetail-ts/inspector

## 2.5.0

### Patch Changes

- @dovetail-ts/core@2.5.0
  - @dovetail-ts/integrations@2.5.0

## 2.4.0

### Patch Changes

- Updated dependencies [5c4cc21]
- Updated dependencies [48bcdb9]
  - @dovetail-ts/core@2.4.0
  - @dovetail-ts/integrations@2.4.0

## 2.3.1

### Patch Changes

- @dovetail-ts/core@2.3.1
  - @dovetail-ts/integrations@2.3.1

## 2.3.0

### Patch Changes

- Updated dependencies [f755bb5]
  - @dovetail-ts/core@2.3.0
  - @dovetail-ts/integrations@2.3.0

## 2.2.0

### Patch Changes

- @dovetail-ts/core@2.2.0
  - @dovetail-ts/integrations@2.2.0

## 2.1.0

### Patch Changes

- Updated dependencies [4e00c07]
- Updated dependencies [a00a8c5]
  - @dovetail-ts/integrations@2.1.0
  - @dovetail-ts/core@2.1.0

## 2.0.1

### Patch Changes

- @dovetail-ts/core@2.0.1
  - @dovetail-ts/integrations@2.0.1

## 2.0.0

### Patch Changes

- @dovetail-ts/core@2.0.0
  - @dovetail-ts/integrations@2.0.0

## 1.1.2

### Patch Changes

- cd78b04: The homepage and the docs links are now on https://ember-workbench.dev/.
- Updated dependencies [cd78b04]
  - @dovetail-ts/core@1.1.2
  - @dovetail-ts/integrations@1.1.2

## 1.1.1

### Patch Changes

- @dovetail-ts/core@1.1.1
  - @dovetail-ts/integrations@1.1.1

## 1.1.0

### Patch Changes

- 26bccab: Accept Switchyard 0.8 and Harnessed 0.11. An app on these versions now gets one copy of each.

  - `@dovetail-ts/core` accepts `@switchyard-ts/core` at `>=0.5.0 <0.9.0`. Before, it accepted only `0.5.0`.
  - `@dovetail-ts/inspector` accepts `@switchyard-ts/core`, `@switchyard-ts/ember` and `@switchyard-ts/graph` at `>=0.5.0 <0.9.0`. Before, it accepted only `0.5.0`.
  - `@dovetail-ts/test-support` accepts `@harnessed-ts/core`, `@harnessed-ts/dom` and `@harnessed-ts/should` at `^0.10.0 || ^0.11.0`.

  The ranges keep the old versions, so an app on Switchyard 0.5 or Harnessed 0.10 continues to work. The code needs no change. The maintainer can change the ranges to accept only the new versions.

- Updated dependencies [26bccab]
  - @dovetail-ts/core@1.1.0
  - @dovetail-ts/integrations@1.1.0

## 1.0.1

### Patch Changes

- 21b3dbf: Publish through OIDC trusted publishing only, with the Ember Workbench release kit. Each version from this release on has npm provenance.
- Updated dependencies [21b3dbf]
  - @dovetail-ts/core@1.0.1
  - @dovetail-ts/integrations@1.0.1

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
  - @dovetail-ts/core@1.0.0
  - @dovetail-ts/integrations@1.0.0
