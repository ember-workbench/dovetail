# @dovetail-ts/crdt-automerge

The Automerge `DocEngine` of Dovetail, on `@automerge/automerge`.

Part of [Dovetail](https://ember-workbench.dev/dovetail/).

## Use it

```ts
import { automergeEngine } from '@dovetail-ts/crdt-automerge'

const engine = automergeEngine()
const handle = engine.create()
handle.change(doc => {
  doc.body = 'Hello'
})
```

- `handle.doc` is the Automerge document now. `handle.change(fn, origin)` changes it.
- Make a root key on one peer only. Two peers that make the same root key at the same time
  conflict, and Automerge keeps one value only.
- `handle.map(name)` keeps each key in its own root key (`${name}/${key}`), so the keys of
  two peers do not conflict.
- The state vector is the heads of the document.

## Capabilities

| Capability       | Value | Why                                                                       |
| ---------------- | ----- | ------------------------------------------------------------------------- |
| `tiptap`         | false | `@automerge/prosemirror` 0.2 makes its own schema, not the Tiptap schema. |
| `cursors`        | false | There is no Tiptap binding.                                               |
| `undo`           | false | Automerge has no undo manager.                                            |
| `history`        | true  | A version keeps the heads. `open` uses `view`.                            |
| `commentAnchors` | true  | Automerge cursors in a text root key.                                     |
| `sheet`          | false | `list` throws a `CapabilityError`. Only the Yjs engine has a shared list. |
| `code`           | false | `text` throws a `CapabilityError`. Only the Yjs engine has a shared text. |

`@dovetail-ts/tiptap` gives a `CapabilityError` for an Automerge document.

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
