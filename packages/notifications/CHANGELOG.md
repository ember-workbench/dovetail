# @dovetail-ts/notifications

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
  - @dovetail-ts/warp-drive@2.5.0

## 2.4.0

### Patch Changes

- 4c06466: Fixes in the inbox and the activity feed:

  - A mark all read in another tab sends one count request. It sent one for each unread notification
    that was not loaded.
  - A retry of a count request that failed removes the error of the inbox.
  - A mark all read that fails keeps an archive, or a read time of another tab, that the server
    acked in the meantime.
  - "Mark as read" in the All tab moves the focus to the Archive button of the row.
  - `describeGroup` counts each target one time: three edits of one note give "ana edited note a",
    not "ana edited 3 notes".

- Updated dependencies [5c4cc21]
  - @dovetail-ts/core@2.4.0
  - @dovetail-ts/warp-drive@2.4.0
  - @dovetail-ts/protocol@2.4.0

## 2.3.1

### Patch Changes

- @dovetail-ts/core@2.3.1
  - @dovetail-ts/protocol@2.3.1
  - @dovetail-ts/warp-drive@2.3.1

## 2.3.0

### Patch Changes

- Updated dependencies [f755bb5]
  - @dovetail-ts/protocol@2.3.0
  - @dovetail-ts/core@2.3.0
  - @dovetail-ts/warp-drive@2.3.0

## 2.2.0

### Patch Changes

- @dovetail-ts/core@2.2.0
  - @dovetail-ts/protocol@2.2.0
  - @dovetail-ts/warp-drive@2.2.0

## 2.1.0

### Patch Changes

- Updated dependencies [a00a8c5]
  - @dovetail-ts/core@2.1.0
  - @dovetail-ts/warp-drive@2.1.0
  - @dovetail-ts/protocol@2.1.0

## 2.0.1

### Patch Changes

- b8e432c: A Switchyard statechart now holds the state of `NotificationInbox` (`idle`, `loading` or `error`). The inbox stays `loading` until each page that is in progress loads. Before, the first request to end set `idle`, also when a page was still in progress.
- 684bc13: Show the built-in strings through a msgid translator.

  - Each string that the components show is now in `messages`, in the msgid shape (`id`, `message`, `plural`). The packages export it from the root and from `./messages`.
  - When the app registers a translator as `translator:main`, the components and the toast bridge show its text. Without a translator, they show English, as before.
  - `connectionLabel`, `syncStatus`, `typingText`, `describeWrite`, `describeError` and `bridgeToasts` take an optional translate function.
  - `InboxHarness` finds the Unread and All tabs by a test id, so it works with a translator.
  - The packages follow the msgid contract: they declare the `Message` and `Translator` types and format English themselves. They have no runtime dependency on `msgid`.
  - `@dovetail-ts/test-support` has a `StringsHarness` that finds built-in strings that did not go through the msgid pseudo-locale translator.
  - The `dovetail-testing` skill lists `StringsHarness`.

- @dovetail-ts/core@2.0.1
  - @dovetail-ts/protocol@2.0.1
  - @dovetail-ts/warp-drive@2.0.1

## 2.0.0

### Patch Changes

- @dovetail-ts/core@2.0.0
  - @dovetail-ts/warp-drive@2.0.0
  - @dovetail-ts/protocol@2.0.0

## 1.1.2

### Patch Changes

- cd78b04: The homepage and the docs links are now on https://ember-workbench.dev/.
- Updated dependencies [cd78b04]
  - @dovetail-ts/core@1.1.2
  - @dovetail-ts/protocol@1.1.2
  - @dovetail-ts/warp-drive@1.1.2

## 1.1.1

### Patch Changes

- @dovetail-ts/core@1.1.1
  - @dovetail-ts/protocol@1.1.1
  - @dovetail-ts/warp-drive@1.1.1

## 1.1.0

### Patch Changes

- Updated dependencies [26bccab]
  - @dovetail-ts/core@1.1.0
  - @dovetail-ts/warp-drive@1.1.0
  - @dovetail-ts/protocol@1.1.0

## 1.0.1

### Patch Changes

- 21b3dbf: Publish through OIDC trusted publishing only, with the Ember Workbench release kit. Each version from this release on has npm provenance.
- Updated dependencies [21b3dbf]
  - @dovetail-ts/core@1.0.1
  - @dovetail-ts/protocol@1.0.1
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
  - @dovetail-ts/protocol@1.0.0
  - @dovetail-ts/warp-drive@1.0.0
