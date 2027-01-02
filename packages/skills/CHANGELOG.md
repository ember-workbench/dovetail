# @dovetail-ts/skills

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

No changes in this release.

## 2.0.1

### Patch Changes

- 684bc13: Show the built-in strings through a msgid translator.

  - Each string that the components show is now in `messages`, in the msgid shape (`id`, `message`, `plural`). The packages export it from the root and from `./messages`.
  - When the app registers a translator as `translator:main`, the components and the toast bridge show its text. Without a translator, they show English, as before.
  - `connectionLabel`, `syncStatus`, `typingText`, `describeWrite`, `describeError` and `bridgeToasts` take an optional translate function.
  - `InboxHarness` finds the Unread and All tabs by a test id, so it works with a translator.
  - The packages follow the msgid contract: they declare the `Message` and `Translator` types and format English themselves. They have no runtime dependency on `msgid`.
  - `@dovetail-ts/test-support` has a `StringsHarness` that finds built-in strings that did not go through the msgid pseudo-locale translator.
  - The `dovetail-testing` skill lists `StringsHarness`.

## 2.0.0

No changes in this release.

## 1.1.2

### Patch Changes

- cd78b04: The homepage and the docs links are now on https://ember-workbench.dev/.

## 1.1.1

No changes in this release.

## 1.1.0

### Patch Changes

- 493673e: Comment edit and remove. `threads.edit(commentId, body)` changes the body of a comment and sets `editedAt`. `threads.remove(commentId)` keeps the record with an empty body and `deleted: true`, so the replies keep their place. `threads.removeThread(threadId)` removes a thread and its comments. Each method writes only the keys of its comments, so the changes of peers at the same time stay. `onActivity` gets the new `comment-edited`, `comment-removed` and `thread-removed` events. The methods do not check the author: the app must check it on the server (ADR 0025). The `dovetail-coedit` skill shows the new methods.
- 493673e: `<Dovetail::Editor>` takes `@extensions`, a list of Tiptap extensions of the app. The editor adds them after StarterKit and the Dovetail extension, and they cannot replace these two. The block gets `editor`, the Tiptap editor, next to `presence` and `features`. It is undefined until the editor starts with the doc session. `EditorHarness.marked(id)` gives the text of each element of the content with the `data-test-<id>` attribute, for the marks and the decorations of an extension. The `dovetail-coedit` skill shows the new argument and the new yield.
- 26bccab: Add `RecordedHarness` to `@dovetail-ts/test-support`. It gives a `should` check to a value that is not on the page, for example the warnings of a server: `await RecordedHarness.of(ember(), () => warnings).value().should.deep.equal([])`. Harnessed 0.11 gives `should` only to the methods of a harness, so a check of such a value needs a harness. With `retryAssertions` on, the check reads the value again on each try.

  The `dovetail-testing` skill of `@dovetail-ts/skills` lists `RecordedHarness`.

- dd2e5e3: The Node server takes a `bus` option, so an app can run more than one server process (ADR 0027). A `ServerBus` has `publish(message)` and `subscribe(listener)`, for example on Redis pub/sub or Postgres LISTEN/NOTIFY. It carries the feed ops, the doc updates and the awareness states of each room to the other servers. Give the same `docs` and `notifications` stores to each server. With a bus, each cursor has the id of the server (`c<seq>.<id>`), so a join with the cursor of another server gets `reset: true` and the client loads the room again. Without a bus, nothing changes. `MemoryServerBus` connects two servers in one test. The `dovetail-server` skill shows the option.
- 3eae8fd: The new entry `@dovetail-ts/server/postgres` has the stores and the bus on Postgres (ADR 0028): `PostgresDocPersistence`, `PostgresNotificationStore`, `PostgresServerBus` on LISTEN/NOTIFY (a large message goes through a table), `migrate(db)` and `POSTGRES_SCHEMA`. It has no runtime dependency: give it a `pg.Pool`, a `Pool` of `@neondatabase/serverless`, or PGlite. `pgListener(connect)` keeps a LISTEN on a client of its own, and connects again after a drop. The `dovetail-server` skill shows the setup.
- 3eae8fd: With a `bus`, each `POST /sse` sends its frame on the bus to the server of its stream (ADR 0028), so an SSE client works behind a load balancer with no sticky sessions, and on a Vercel Function. The frames keep their order. The bus carries the SHA-256 of the `Authorization` header, not the token. A POST gets 202 when the bus has the frame, and 503 when the bus fails. The server of the stream ends the stream when the digest is different. Without a bus, nothing changes. The server has two new members: `bus` and `sendFrame(frame)`. The new `nodeServer(server, { path })` gives the Node HTTP server of the routes, with the WebSocket upgrade, before it listens: a Vercel Function exports it. The `dovetail-server` skill tells how to run on Vercel.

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
