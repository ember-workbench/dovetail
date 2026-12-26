# @dovetail-ts/crdt-yjs

The Yjs `DocEngine` of Dovetail. Yjs is the reference engine. It has all the capabilities:
the Tiptap binding, remote cursors, per-user undo, version history, comment anchors, the
shared list (`sheet`) and the shared text (`code`).

Part of [Dovetail](https://ember-workbench.dev/dovetail/).

## Make a document

```ts
import { yjsEngine } from '@dovetail-ts/crdt-yjs'

const engine = yjsEngine()
const handle = engine.create()
const copy = engine.load(handle.snapshot())
```

`handle.doc` is the `Y.Doc`. `handle.yAwareness` is the y-protocols `Awareness` of that document.
Use them only for Yjs bindings. All other code uses the `DocHandle` interface of
`@dovetail-ts/crdt`.

## Sync

The `doc-sync` and `doc-update` messages of the protocol carry the bytes of these calls:

```ts
import { applySyncStep, syncStep1 } from '@dovetail-ts/crdt'

send(syncStep1(handle)) // step 1: the state vector
const answer = applySyncStep(handle, received, 'remote') // step 1 gives step 2; step 2 merges
handle.onUpdate((update, origin) => {
  if (origin !== 'remote') send({ update }) // doc-update
})
```

Give each update from a peer a remote origin. Then `onUpdate` does not send it back.

## Offline edits

While the client is offline, append each local update to a `DocStorage`. When the client is
online again, send the stored updates, run the sync steps, and clear the storage.

## Awareness

`handle.awareness` uses the ids and the JSON states of the `awareness` message:

- `setLocalStateField('user', { id, name, color })` changes the local state.
- `onChange(change => …)` tells you about each change. When `change.local` is true, send
  `getLocalState()`.
- `applyRemoteState(clientId, state)` applies a received state. A null state removes the client.

Remote clients get negative ids in `yAwareness`, so they never match the local Yjs client id.

## Undo, positions and versions

- `undoScope(origin)` undoes only the changes that have that origin.
- `relativePosition(field, index)` gives a position in a root type that follows edits.
  `absolutePosition(position)` gives its index now.
- `versions.create({ name, by })` keeps a copy of the content in the `dovetail:versions` map, so
  the versions sync. `versions.open(id)` gives a document for a preview. Destroy it after use.
  `versions.restore(id, origin)` makes the content equal to the version, as a new change.

A version keeps a copy of the content root types only. The root types with a name that starts
with `dovetail:` (the comment threads and the versions) are not in the copy, and a restore does
not change them. Each version adds the size of the content to the document.
