# @dovetail-ts/crdt-loro

The Loro `DocEngine` of Dovetail, on `loro-crdt`.

Part of [Dovetail](https://ember-workbench.dev/dovetail/).

## Use it

```ts
import { loroEngine } from '@dovetail-ts/crdt-loro'

const engine = loroEngine()
const handle = engine.create()
```

- `handle.doc` is the `LoroDoc`. Use `handle.transact(doc => …, origin)` to change it and commit
  the change with an origin.
- Start a new document on one peer only. The other peers load its snapshot
  (`engine.load(bytes)`) or its updates before they start an editor. Two empty documents that
  both start the content of an editor make two roots, and one of them is lost.
- For Tiptap, use `loroBinding` from `@dovetail-ts/tiptap/loro`.

## Capabilities

Five capabilities are true, and tests prove each one. `sheet` and `code` are false: `list`
and `text` throw a `CapabilityError`.

- `history`: a version keeps the frontiers of the document. `open` uses `forkAt`, and
  `restore` applies the diff back to the version. The comment threads and the versions stay.
- `undo`: the `UndoManager` of Loro. It undoes the local changes of the document and never the
  changes of peers. It cannot filter the local changes by origin, so `undoScope(origin)` does
  not use `origin`. It does not undo the shared maps (threads and versions). The undo of the
  edit that makes the text of a paragraph also removes the text of peers in that paragraph.
- `commentAnchors`: Loro cursors in a text root container (`relativePosition(field, index)`).

## The capability matrix

| Feature         | Yjs (`y-prosemirror`)      | Loro (`loro-prosemirror`)                              | Automerge (`@automerge/prosemirror`)                                         |
| --------------- | -------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------- |
| Tiptap binding  | Yes                        | Yes (`loroBinding`, `@dovetail-ts/tiptap/loro`)        | No: `@automerge/prosemirror` 0.2 makes its own schema, not the Tiptap schema |
| Remote cursors  | Yes                        | Yes (the caret plugin of `loro-prosemirror`)           | No: no Tiptap binding                                                        |
| Per-user undo   | Yes (`UndoManager` origin) | Yes (Loro `UndoManager`: local changes, not by origin) | No: Automerge has no undo manager                                            |
| Version history | Yes (snapshots)            | Yes (native: frontiers, `forkAt`, diff)                | Yes (native: heads, `view`), engine API only                                 |
| Comment anchors | Yes (relative positions)   | Yes (Loro cursors)                                     | Yes (Automerge cursors), engine API only                                     |
| Shared list     | Yes (`Y.Array`)            | No: `list` throws a `CapabilityError`                  | No: `list` throws a `CapabilityError`                                        |
| Shared text     | Yes (`Y.Text`)             | No: `text` throws a `CapabilityError`                  | No: `text` throws a `CapabilityError`                                        |
