# @dovetail-ts/crdt-automerge

## 2.5.0

### Patch Changes

- @dovetail-ts/crdt@2.5.0

## 2.4.0

### Patch Changes

- @dovetail-ts/crdt@2.4.0

## 2.3.1

### Patch Changes

- @dovetail-ts/crdt@2.3.1

## 2.3.0

### Patch Changes

- @dovetail-ts/crdt@2.3.0

## 2.2.0

### Patch Changes

- @dovetail-ts/crdt@2.2.0

## 2.1.0

### Patch Changes

- Updated dependencies [a00a8c5]
  - @dovetail-ts/crdt@2.1.0

## 2.0.1

### Patch Changes

- @dovetail-ts/crdt@2.0.1

## 2.0.0

### Major Changes

- 08954be: `DocHandle` gets `text(name)`, a plain text that merges character by character (`SharedText`),
  and `EngineCapabilities` gets `code`. The Yjs engine has `code: true`, and `text(name)` is the
  `Y.Text` of `handle.doc.getText(name)`, so a CodeMirror binding (y-codemirror.next) can use it
  with `handle.yAwareness` for remote cursors. The Loro and Automerge engines have `code: false`,
  and their `text` throws a `CapabilityError`. This is a breaking change for an engine that you
  write: add `text` and `code` to it.
- 08954be: `DocHandle` gets `list(name)`, an ordered list of JSON values (`SharedList`), and
  `EngineCapabilities` gets `sheet`. The Yjs engine has `sheet: true`. The Loro and Automerge
  engines have `sheet: false`, and their `list` throws a `CapabilityError`. This is a breaking
  change for an engine that you write: add `list` and `sheet` to it.

### Patch Changes

- Updated dependencies [08954be]
- Updated dependencies [08954be]
  - @dovetail-ts/crdt@2.0.0

## 1.1.2

### Patch Changes

- ba10749: After a merged update, the Automerge document loads its saved bytes again. With Automerge 3.5.0,
  some merges of concurrent writes to one map key kept an old value in memory, so two peers with
  the same changes showed different values. The load costs time in proportion to the size of the
  document for each merged update.
- cd78b04: The homepage and the docs links are now on https://ember-workbench.dev/.
- Updated dependencies [cd78b04]
  - @dovetail-ts/crdt@1.1.2

## 1.1.1

### Patch Changes

- @dovetail-ts/crdt@1.1.1

## 1.1.0

### Patch Changes

- @dovetail-ts/crdt@1.1.0

## 1.0.1

### Patch Changes

- 21b3dbf: Publish through OIDC trusted publishing only, with the Ember Workbench release kit. Each version from this release on has npm provenance.
- Updated dependencies [21b3dbf]
  - @dovetail-ts/crdt@1.0.1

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
