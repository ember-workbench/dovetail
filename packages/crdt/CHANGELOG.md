# @dovetail-ts/crdt

## 2.5.0

No changes in this release.

## 2.4.0

No changes in this release.

## 2.3.1

No changes in this release.

## 2.3.0

No changes in this release.

## 2.2.0

No changes in this release.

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

## 2.0.1

No changes in this release.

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

## 1.1.2

### Patch Changes

- cd78b04: The homepage and the docs links are now on https://ember-workbench.dev/.

## 1.1.1

No changes in this release.

## 1.1.0

No changes in this release.

## 1.0.1

### Patch Changes

- 21b3dbf: Publish through OIDC trusted publishing only, with the Ember Workbench release kit. Each version from this release on has npm provenance.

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
