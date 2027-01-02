# 0030: Server writes, a local doc cache and a tracked map

Status: proposed (2026-12-07). ADR 0045 changes when a session saves its snapshot.

## Context

The Kiln tracker keeps the issues of a team in one Dovetail document (WI-27 of the Kiln tracker
PRD). Kiln has three needs that Dovetail does not meet:

- A webhook or a job changes an issue on the server, for example when a pull request merges.
  Until now, only a client could make a doc update.
- A cold start of a large team document waits for the sync. The content must show at once,
  also offline.
- An Ember template reads the entries of a shared map, and must render again at each change.

## Decisions

- `DovetailServer.writeDoc(room, doc, update)` stores an update that the host made, and relays
  it to the room and on the bus. The `origin` of the `doc-update` message is the literal
  `server` (`SERVER_ORIGIN`). The wire format does not change: `origin` was an optional name.
- `DovetailServer.changeDoc(room, doc, engine, change)` loads the stored updates into a new
  document of `engine`, runs `change`, and gives the difference to `writeDoc`. It gives false
  when nothing changed.
- This changes a rule of ADR 0002: the server reads a document only when the host gives
  `changeDoc` an engine. The server package still has no dependency on a CRDT package:
  `ServerDocHandle` names the methods that it uses.
- These updates do not go to `validateUpdate`, because trusted host code made them.
- `@dovetail-ts/crdt` gets the `DocCache` interface (`load`, `save`) and `MemoryDocCache`.
  `@dovetail-ts/core` gets `IndexedDBDocCache` and `openDocCacheDB`. The cache is a database of
  its own (`dovetail-cache`, or `<dbName>-cache` in Ember), with one `snapshots` store and the
  key `[room, doc]`. The database `dovetail` stays at version 1.
- A `DocSession` with a `cache` applies the snapshot before the stored updates and the sync. It
  saves a new snapshot when it is synced, and at `destroy()` after a `start()`. A snapshot that
  the engine cannot load is skipped. A cache that cannot load does not stop the session.
- The Ember service has the option `docCache`. The default is no cache, so document content
  stays on the device only when the host asks for it.
- `TrackedSharedMap` of `@dovetail-ts/ember` wraps a `SharedMap`. One tracked revision changes at
  each change of the map, so each read renders again.

## Alternatives

- **A server write as a fake client session.** It needs a transport and a join, and its origin
  is a random session id, so clients cannot see that the server made it.
- **A snapshot in `DocStorage`.** `clear` removes the rows at each sync, and the storage holds
  only the updates that the server does not have. A separate cache keeps the two jobs apart.
- **The cache on by default.** It keeps document content on shared devices after a logout,
  with no choice for the host.
- **A tracked revision for each key.** It renders less in a large grid, but it is more code.
  The one revision is enough until a grid shows a problem.
- **A `snapshots` store in the database `dovetail` (version 2).** The tabs of 1.1 have no
  `versionchange` handler, so the open of version 2 waits until each old tab closes. The write
  queue of each host then waits, also with no cache. And a delete of the cache at a logout
  would also delete the queued writes.

## Consequences

- The Ruby server does not have `changeDoc` or `writeDoc` yet.
- `DocCache` has no `clear`. A host that turns on the cache deletes the cache database at a
  logout. The queued writes stay in the database `dovetail`.
- The cache has no eviction. Each document that a device opens keeps one snapshot.
- The session saves a full snapshot at each sync confirm. On a large document, this costs one
  encode and one IndexedDB write for each burst of edits.
