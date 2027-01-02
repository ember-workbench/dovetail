# CRDT engines and the capability matrix

Dovetail hides the CRDT library behind one interface, `DocEngine` of `@dovetail-ts/crdt`. Three
engines ship in 1.0: Yjs, Loro and Automerge.

## The engines

| Package                       | Engine    | Make a document              |
| ----------------------------- | --------- | ---------------------------- |
| `@dovetail-ts/crdt-yjs`       | Yjs       | `yjsEngine().create()`       |
| `@dovetail-ts/crdt-loro`      | Loro      | `loroEngine().create()`      |
| `@dovetail-ts/crdt-automerge` | Automerge | `automergeEngine().create()` |

Yjs is the reference engine. It has all the capabilities.

```ts
import { yjsEngine } from '@dovetail-ts/crdt-yjs'

const engine = yjsEngine()
const handle = engine.create()
const copy = engine.load(handle.snapshot())
```

## The interface

- `DocEngine`: `name`, `capabilities`, `create()` and `load(bytes)`.
- `DocHandle`: the updates (`applyUpdate`, `encodeUpdate`, `onUpdate`), the state vector,
  `snapshot()`, `map(name)` (a map of JSON values), `list(name)` (an ordered list of JSON
  values), `text(name)` (a shared text), `awareness`, and the optional `versions`,
  `undoScope`, `relativePosition` and `absolutePosition`.
- `syncStep1(handle)` and `applySyncStep(handle, step, origin)`: the two steps of the
  `doc-sync` message.
- `DocStorage` and `MemoryDocStorage`: the doc updates that wait while the client is offline.
  `IndexedDBDocStorage` of `@dovetail-ts/core` keeps them in IndexedDB.

A server relays the bytes of an engine and does not read them, so each server works with each
engine. The server reads a document only when your code gives `changeDoc` an engine (ADR 0030).

## The local cache

A `DocCache` keeps the last snapshot of each document. A `DocSession` with a `cache` applies the
snapshot before the sync, so the content shows at once, also offline. The session saves a new
snapshot when it is synced, and when the connection or the session stops while it is synced. Thus the
cache has only content that the server has. The other updates wait in the `DocStorage`.

| Part                | Where the snapshots are                           |
| ------------------- | ------------------------------------------------- |
| `IndexedDBDocCache` | IndexedDB, in the database of `openDocCacheDB()`. |
| `MemoryDocCache`    | Memory, for tests.                                |

In Ember, set `docCache: true` in `configure()`. The snapshots go in the database
`<dbName>-cache`, apart from the write queue. At a logout, delete that database: the writes that
wait stay. The default is no cache, so the content of a document stays on the device only when
your app asks for it. A snapshot that the engine cannot
load is skipped, and the sync gives the content.

## A tracked map in Ember

`TrackedSharedMap` of `@dovetail-ts/ember` wraps a shared map for templates. Each read
(`get`, `has`, `entries`, `keys`, `size`) is tracked, and each change, here or from a peer,
renders the reads again.

```ts
import { TrackedSharedMap } from '@dovetail-ts/ember'

const live = this.dovetail.doc(this, 'team:web', yjsEngine())
const issues = new TrackedSharedMap(live.handle.map('issues'))
issues.set('KLN-12', { title: 'Fix the sync' })
// Call issues.destroy() when the owner is destroyed.
```

## The capability matrix

An engine reports a feature only when tests of its `DocEngine` API prove it. The engines do not
have the same features.

| Feature         | Yjs (`y-prosemirror`)      | Loro (`loro-prosemirror`)                              | Automerge (`@automerge/prosemirror`)                                         |
| --------------- | -------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------- |
| Tiptap binding  | Yes                        | Yes (`loroBinding`, `@dovetail-ts/tiptap/loro`)        | No: `@automerge/prosemirror` 0.2 makes its own schema, not the Tiptap schema |
| Remote cursors  | Yes                        | Yes (the caret plugin of `loro-prosemirror`)           | No: no Tiptap binding                                                        |
| Per-user undo   | Yes (`UndoManager` origin) | Yes (Loro `UndoManager`: local changes, not by origin) | No: Automerge has no undo manager                                            |
| Version history | Yes (snapshots)            | Yes (native: frontiers, `forkAt`, diff)                | Yes (native: heads, `view`), engine API only                                 |
| Comment anchors | Yes (relative positions)   | Yes (Loro cursors)                                     | Yes (Automerge cursors), engine API only                                     |
| Shared list     | Yes (`Y.Array`)            | No: `list` throws a `CapabilityError`                  | No: `list` throws a `CapabilityError`                                        |
| Shared text     | Yes (`Y.Text`)             | No: `text` throws a `CapabilityError`                  | No: `text` throws a `CapabilityError`                                        |

The Yjs binding uses the Tiptap extensions on `@tiptap/y-tiptap`, a fork of `y-prosemirror`
(ADR 0013).

`engine.capabilities` has seven fields: `tiptap`, `cursors`, `undo`, `history`,
`commentAnchors`, `sheet` (the shared list) and `code` (the shared text). Check a field before you show a feature. `requireCapability(engine, name)`
throws a `CapabilityError` when the engine does not have the feature.

## Yjs

- `handle.doc` is the `Y.Doc`, and `handle.yAwareness` is its y-protocols `Awareness`. Use them
  only for Yjs bindings. All other code uses the `DocHandle` interface.
- `undoScope(origin)` undoes only the changes of that origin.
- A version keeps a copy of the content root types in the `dovetail:versions` map. The root types
  with a name that starts with `dovetail:` (the threads and the versions) are not in the copy.
  Each version adds the size of the content to the document.

## Loro

- `handle.doc` is the `LoroDoc`. `handle.transact(doc => …, origin)` changes it and commits the
  change with an origin.
- Start a new document on one peer only. The other peers load its snapshot (`engine.load(bytes)`)
  or its updates before they start an editor. Two empty documents that both start the content of
  an editor make two roots, and one of them is lost.
- Undo is the Loro `UndoManager`. It undoes the local changes and never the changes of peers, but
  it cannot filter the local changes by origin. The undo of the edit that makes the text of a
  paragraph also removes the text of peers in that paragraph.
- A version keeps the frontiers of the document. `open` uses `forkAt`, and `restore` applies the
  diff back to the version. The threads and the versions stay.

## Automerge

- `handle.doc` is the Automerge document now. `handle.change(fn, origin)` changes it.
- Make a root key on one peer only. Two peers that make the same root key at the same time
  conflict, and Automerge keeps one value only.
- `handle.map(name)` keeps each key in its own root key (`${name}/${key}`), so the keys of two
  peers do not conflict.
- There is no Tiptap binding. `createDovetail` gives a `CapabilityError` for an Automerge
  document. The versions and the comment anchors work through the engine API only.

## Engines and hosted providers

Hocuspocus, `@liveblocks/yjs` and y-partykit support Yjs only. Their adapters refuse a document
of another engine with an `EngineError`. Read [Hosted adapters](hosted-adapters.md).
