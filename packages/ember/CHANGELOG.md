# @dovetail-ts/ember

## 2.4.0

### Patch Changes

- Updated dependencies [5c4cc21]
- Updated dependencies [c2907f9]
  - @dovetail-ts/core@2.4.0
  - @dovetail-ts/tiptap@2.4.0
  - @dovetail-ts/warp-drive@2.4.0
  - @dovetail-ts/crdt@2.4.0
  - @dovetail-ts/crdt-yjs@2.4.0
  - @dovetail-ts/protocol@2.4.0

## 2.3.1

### Patch Changes

- @dovetail-ts/core@2.3.1
  - @dovetail-ts/crdt@2.3.1
  - @dovetail-ts/crdt-yjs@2.3.1
  - @dovetail-ts/protocol@2.3.1
  - @dovetail-ts/tiptap@2.3.1
  - @dovetail-ts/warp-drive@2.3.1

## 2.3.0

### Patch Changes

- Updated dependencies [f755bb5]
  - @dovetail-ts/protocol@2.3.0
  - @dovetail-ts/core@2.3.0
  - @dovetail-ts/warp-drive@2.3.0
  - @dovetail-ts/tiptap@2.3.0
  - @dovetail-ts/crdt@2.3.0
  - @dovetail-ts/crdt-yjs@2.3.0

## 2.2.0

### Patch Changes

- @dovetail-ts/core@2.2.0
  - @dovetail-ts/crdt@2.2.0
  - @dovetail-ts/crdt-yjs@2.2.0
  - @dovetail-ts/protocol@2.2.0
  - @dovetail-ts/tiptap@2.2.0
  - @dovetail-ts/warp-drive@2.2.0

## 2.1.0

### Minor Changes

- 4e00c07: A Lattice data source on a shared map (Kiln Tracker WI-28).

  - `@dovetail-ts/integrations/lattice`: `mapSource(map, { rowOf, valueOf, compare, origin })`
    gives the entries of a shared map to a Lattice grid, list, board or timeline. Each change of
    the map goes to the subscribers as a transaction. `mutate` and `update` write each edit back
    into the map. `boardMove(source, { lane, rank })` is the `@onMove` of a `LatticeBoard`.
  - `@dovetail-ts/ember`: `TrackedSharedMap.onChange`, so a tracked map is a shared map for
    `mapSource`.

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
  - @dovetail-ts/core@2.1.0
  - @dovetail-ts/crdt-yjs@2.1.0
  - @dovetail-ts/tiptap@2.1.0
  - @dovetail-ts/warp-drive@2.1.0
  - @dovetail-ts/protocol@2.1.0

## 2.0.1

### Patch Changes

- 5314164: The editor sample in the README uses the Joinery `Button`, not a raw `<button>`.
- 684bc13: Show the built-in strings through a msgid translator.

  - Each string that the components show is now in `messages`, in the msgid shape (`id`, `message`, `plural`). The packages export it from the root and from `./messages`.
  - When the app registers a translator as `translator:main`, the components and the toast bridge show its text. Without a translator, they show English, as before.
  - `connectionLabel`, `syncStatus`, `typingText`, `describeWrite`, `describeError` and `bridgeToasts` take an optional translate function.
  - `InboxHarness` finds the Unread and All tabs by a test id, so it works with a translator.
  - The packages follow the msgid contract: they declare the `Message` and `Translator` types and format English themselves. They have no runtime dependency on `msgid`.
  - `@dovetail-ts/test-support` has a `StringsHarness` that finds built-in strings that did not go through the msgid pseudo-locale translator.
  - The `dovetail-testing` skill lists `StringsHarness`.

- Updated dependencies [a939e94]
  - @dovetail-ts/tiptap@2.0.1
  - @dovetail-ts/core@2.0.1
  - @dovetail-ts/crdt@2.0.1
  - @dovetail-ts/crdt-yjs@2.0.1
  - @dovetail-ts/protocol@2.0.1
  - @dovetail-ts/warp-drive@2.0.1

## 2.0.0

### Patch Changes

- Updated dependencies [08954be]
- Updated dependencies [08954be]
  - @dovetail-ts/crdt@2.0.0
  - @dovetail-ts/crdt-yjs@2.0.0
  - @dovetail-ts/core@2.0.0
  - @dovetail-ts/tiptap@2.0.0
  - @dovetail-ts/warp-drive@2.0.0
  - @dovetail-ts/protocol@2.0.0

## 1.1.2

### Patch Changes

- cd78b04: The homepage and the docs links are now on https://ember-workbench.dev/.
- Updated dependencies [cd78b04]
  - @dovetail-ts/core@1.1.2
  - @dovetail-ts/crdt-yjs@1.1.2
  - @dovetail-ts/crdt@1.1.2
  - @dovetail-ts/protocol@1.1.2
  - @dovetail-ts/tiptap@1.1.2
  - @dovetail-ts/warp-drive@1.1.2

## 1.1.1

### Patch Changes

- @dovetail-ts/core@1.1.1
  - @dovetail-ts/crdt@1.1.1
  - @dovetail-ts/crdt-yjs@1.1.1
  - @dovetail-ts/protocol@1.1.1
  - @dovetail-ts/tiptap@1.1.1
  - @dovetail-ts/warp-drive@1.1.1

## 1.1.0

### Minor Changes

- 493673e: `<Dovetail::Editor>` takes `@extensions`, a list of Tiptap extensions of the app. The editor adds them after StarterKit and the Dovetail extension, and they cannot replace these two. The block gets `editor`, the Tiptap editor, next to `presence` and `features`. It is undefined until the editor starts with the doc session. `EditorHarness.marked(id)` gives the text of each element of the content with the `data-test-<id>` attribute, for the marks and the decorations of an extension. The `dovetail-coedit` skill shows the new argument and the new yield.

### Patch Changes

- Updated dependencies [493673e]
- Updated dependencies [26bccab]
  - @dovetail-ts/tiptap@1.1.0
  - @dovetail-ts/core@1.1.0
  - @dovetail-ts/warp-drive@1.1.0
  - @dovetail-ts/crdt@1.1.0
  - @dovetail-ts/crdt-yjs@1.1.0
  - @dovetail-ts/protocol@1.1.0

## 1.0.1

### Patch Changes

- 21b3dbf: Publish through OIDC trusted publishing only, with the Ember Workbench release kit. Each version from this release on has npm provenance.
- Updated dependencies [21b3dbf]
  - @dovetail-ts/core@1.0.1
  - @dovetail-ts/crdt-yjs@1.0.1
  - @dovetail-ts/crdt@1.0.1
  - @dovetail-ts/protocol@1.0.1
  - @dovetail-ts/tiptap@1.0.1
  - @dovetail-ts/warp-drive@1.0.1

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
  - @dovetail-ts/crdt-yjs@1.0.0
  - @dovetail-ts/crdt@1.0.0
  - @dovetail-ts/protocol@1.0.0
  - @dovetail-ts/tiptap@1.0.0
  - @dovetail-ts/warp-drive@1.0.0
