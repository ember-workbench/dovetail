# @dovetail-ts/tiptap

## 2.5.0

### Patch Changes

- @dovetail-ts/crdt@2.5.0
  - @dovetail-ts/crdt-loro@2.5.0
  - @dovetail-ts/crdt-yjs@2.5.0

## 2.4.0

### Patch Changes

- c2907f9: Seven fixes in the comment threads and the Loro binding:

  - The mark of a comment stays on its text while the user types. It was wrong until the next
    transaction.
  - A thread or a comment of a peer that does not have its fields, or an anchor that is no position,
    no longer stops the editor. `threads.list()` skips the record, or gives null for the position.
  - `threads.reply` throws for a thread that is removed or is not in the document, as `resolve` does.
  - With Loro, the editor shows the carets of the peers that were there before it.
  - With Loro, cursor bytes of a peer that are not valid no longer stop the editor.
  - With Loro, a comment on text after a line break marks that text. Its anchor was at the line break.
  - With Loro, the position of a thread is null when its block is gone. It was a position of another
    text, or a position after the end.

- @dovetail-ts/crdt@2.4.0
  - @dovetail-ts/crdt-loro@2.4.0
  - @dovetail-ts/crdt-yjs@2.4.0

## 2.3.1

### Patch Changes

- @dovetail-ts/crdt@2.3.1
  - @dovetail-ts/crdt-loro@2.3.1
  - @dovetail-ts/crdt-yjs@2.3.1

## 2.3.0

### Patch Changes

- @dovetail-ts/crdt@2.3.0
  - @dovetail-ts/crdt-loro@2.3.0
  - @dovetail-ts/crdt-yjs@2.3.0

## 2.2.0

### Patch Changes

- @dovetail-ts/crdt@2.2.0
  - @dovetail-ts/crdt-loro@2.2.0
  - @dovetail-ts/crdt-yjs@2.2.0

## 2.1.0

### Patch Changes

- Updated dependencies [a00a8c5]
  - @dovetail-ts/crdt@2.1.0
  - @dovetail-ts/crdt-loro@2.1.0
  - @dovetail-ts/crdt-yjs@2.1.0

## 2.0.1

### Patch Changes

- a939e94: The Tiptap extension gives test ids to the remote carets, the remote selections and the comment marks (`data-test-dovetail-caret`, `data-test-dovetail-caret-label`, `data-test-dovetail-selection` and `data-test-dovetail-comment`). The new `TiptapEditorHarness` of `@dovetail-ts/test-support` reads them.
- @dovetail-ts/crdt@2.0.1
  - @dovetail-ts/crdt-loro@2.0.1
  - @dovetail-ts/crdt-yjs@2.0.1

## 2.0.0

### Patch Changes

- Updated dependencies [08954be]
- Updated dependencies [08954be]
  - @dovetail-ts/crdt@2.0.0
  - @dovetail-ts/crdt-yjs@2.0.0
  - @dovetail-ts/crdt-loro@2.0.0

## 1.1.2

### Patch Changes

- cd78b04: The homepage and the docs links are now on https://ember-workbench.dev/.
- Updated dependencies [cd78b04]
  - @dovetail-ts/crdt-loro@1.1.2
  - @dovetail-ts/crdt-yjs@1.1.2
  - @dovetail-ts/crdt@1.1.2

## 1.1.1

### Patch Changes

- @dovetail-ts/crdt@1.1.1
  - @dovetail-ts/crdt-loro@1.1.1
  - @dovetail-ts/crdt-yjs@1.1.1

## 1.1.0

### Minor Changes

- 493673e: Comment edit and remove. `threads.edit(commentId, body)` changes the body of a comment and sets `editedAt`. `threads.remove(commentId)` keeps the record with an empty body and `deleted: true`, so the replies keep their place. `threads.removeThread(threadId)` removes a thread and its comments. Each method writes only the keys of its comments, so the changes of peers at the same time stay. `onActivity` gets the new `comment-edited`, `comment-removed` and `thread-removed` events. The methods do not check the author: the app must check it on the server (ADR 0025). The `dovetail-coedit` skill shows the new methods.

### Patch Changes

- @dovetail-ts/crdt@1.1.0
  - @dovetail-ts/crdt-loro@1.1.0
  - @dovetail-ts/crdt-yjs@1.1.0

## 1.0.1

### Patch Changes

- 21b3dbf: Publish through OIDC trusted publishing only, with the Ember Workbench release kit. Each version from this release on has npm provenance.
- Updated dependencies [21b3dbf]
  - @dovetail-ts/crdt-loro@1.0.1
  - @dovetail-ts/crdt-yjs@1.0.1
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
  - @dovetail-ts/crdt-loro@1.0.0
  - @dovetail-ts/crdt-yjs@1.0.0
  - @dovetail-ts/crdt@1.0.0
