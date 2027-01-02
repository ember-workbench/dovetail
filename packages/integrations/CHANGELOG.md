# @dovetail-ts/integrations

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
  - @dovetail-ts/core@2.5.0

## 2.4.0

### Patch Changes

- 48bcdb9: Fixes in the Lattice, Benchdog and Switchyard bindings:

  - `liveRows` gives an `add` for a row that comes back after its delete. It gave an `update`, and
    the grid did not have the row. Each subscriber of one source now gets the same transactions.
  - `notifyApprovals` and `notifySchedules` send an error of `approvers` or `recipients` to
    `onError`. The error rejected the write, but the store had the change already.
  - `transitionLog` with `limit: 0` keeps no entry. It kept each one.

- Updated dependencies [5c4cc21]
  - @dovetail-ts/core@2.4.0
  - @dovetail-ts/protocol@2.4.0

## 2.3.1

### Patch Changes

- @dovetail-ts/core@2.3.1
  - @dovetail-ts/protocol@2.3.1

## 2.3.0

### Patch Changes

- Updated dependencies [f755bb5]
  - @dovetail-ts/protocol@2.3.0
  - @dovetail-ts/core@2.3.0

## 2.2.0

### Patch Changes

- @dovetail-ts/core@2.2.0
  - @dovetail-ts/protocol@2.2.0

## 2.1.0

### Minor Changes

- 4e00c07: A Lattice data source on a shared map (Kiln Tracker WI-28).

  - `@dovetail-ts/integrations/lattice`: `mapSource(map, { rowOf, valueOf, compare, origin })`
    gives the entries of a shared map to a Lattice grid, list, board or timeline. Each change of
    the map goes to the subscribers as a transaction. `mutate` and `update` write each edit back
    into the map. `boardMove(source, { lane, rank })` is the `@onMove` of a `LatticeBoard`.
  - `@dovetail-ts/ember`: `TrackedSharedMap.onChange`, so a tracked map is a shared map for
    `mapSource`.

### Patch Changes

- Updated dependencies [a00a8c5]
  - @dovetail-ts/core@2.1.0
  - @dovetail-ts/protocol@2.1.0

## 2.0.1

### Patch Changes

- @dovetail-ts/core@2.0.1
  - @dovetail-ts/protocol@2.0.1

## 2.0.0

### Patch Changes

- @dovetail-ts/core@2.0.0
  - @dovetail-ts/protocol@2.0.0

## 1.1.2

### Patch Changes

- cd78b04: The homepage and the docs links are now on https://ember-workbench.dev/.
- Updated dependencies [cd78b04]
  - @dovetail-ts/core@1.1.2
  - @dovetail-ts/protocol@1.1.2

## 1.1.1

### Patch Changes

- @dovetail-ts/core@1.1.1
  - @dovetail-ts/protocol@1.1.1

## 1.1.0

### Patch Changes

- Updated dependencies [26bccab]
  - @dovetail-ts/core@1.1.0
  - @dovetail-ts/protocol@1.1.0

## 1.0.1

### Patch Changes

- 21b3dbf: Publish through OIDC trusted publishing only, with the Ember Workbench release kit. Each version from this release on has npm provenance.
- Updated dependencies [21b3dbf]
  - @dovetail-ts/core@1.0.1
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
  - @dovetail-ts/core@1.0.0
  - @dovetail-ts/protocol@1.0.0
