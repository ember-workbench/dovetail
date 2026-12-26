# @dovetail-ts/crdt

The `DocEngine` and `DocStorage` interfaces that every CRDT engine and doc store implements.

Part of [Dovetail](https://ember-workbench.dev/dovetail/).

- `DocEngine`: `name`, `capabilities`, `create()` and `load(bytes)`.
- `DocHandle`: updates, state vectors, `map(name)`, `list(name)`, `text(name)`, `awareness`, and
  the optional `versions`,
  `undoScope`, `relativePosition` and `absolutePosition`.
- `syncStep1` and `applySyncStep`: the two steps of the `doc-sync` message.
- `CapabilityError` and `requireCapability`: the error for a feature that an engine does not have.
- `DocStorage` and `MemoryDocStorage`: the doc updates that wait while the client is offline.

The Yjs engine (`@dovetail-ts/crdt-yjs`) is the reference implementation.
