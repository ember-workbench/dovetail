# Dovetail plan

Dovetail is the Ember Workbench tool for real-time and offline sync. It pushes server
changes into the WarpDrive store, applies optimistic updates, queues writes when the client
is offline, and gives live co-edit in the Tiptap editor through CRDTs. It ships presence and
status components, a Node server, a Rails gem, a marketing page and a guide.

A dovetail joint holds two boards together. Each board keeps its own shape.

The user made the decisions below through 20 questions on 2026-12-03. Each decision group
has an ADR in `docs/adr/`.

## Decisions

| #   | Topic            | Decision                                                                                              |
| --- | ---------------- | ----------------------------------------------------------------------------------------------------- |
| 1   | Name             | Dovetail. Repo `joegaudet/dovetail`, npm scope `@dovetail-ts`, gems `dovetail` and `dovetail-rails`.  |
| 2   | CRDT engine      | Pluggable. One `DocEngine` interface.                                                                 |
| 3   | Transports       | WebSocket, SSE, Rails ActionCable, Socket.IO and hosted providers. Socket.IO added 2026-12-12.        |
| 4   | Server           | A Node server, a Rails gem and a Django app. All pass one conformance suite. Django added 2026-12-12. |
| 5   | CRDT adapters    | Yjs, Loro and Automerge in 1.0.                                                                       |
| 6   | Hosted adapters  | Hocuspocus, Liveblocks, PartyKit/PartyServer, Supabase Realtime and Neon Realtime.                    |
| 7   | Store sync       | The server pushes JSON:API documents and delete operations. The store upserts them.                   |
| 8   | Conflicts        | Optimistic changes rebase on server state. A reject rolls back and shows an error.                    |
| 9   | Queue storage    | IndexedDB. A leader tab (Web Locks) drains the queue.                                                 |
| 10  | Replay failures  | Network errors retry with backoff. A 4xx reject goes to a dead-letter list.                           |
| 11  | Tiptap location  | The `@dovetail-ts/tiptap` package. It has no hard dependency on Joinery or Formwright.                |
| 12  | Co-edit features | Remote cursors, per-user undo, version history and anchored comments.                                 |
| 13  | Components       | Avatar stack with online dot, connection badge, live cursors, typing and sync indicators.             |
| 14  | Style            | Built on Joinery components and tokens.                                                               |
| 15  | Integrations     | Switchyard, Millwork, Benchdog and Lattice.                                                           |
| 16  | Auth             | Host hooks: `getToken()` on the client, `authorize(user, room, action)` on the server.                |
| 17  | Marketing page   | A live two-pane demo above the fold. It uses an in-page transport and no server.                      |
| 18  | Guide            | A tutorial app, one guide for each feature, server and Rails guides, and a testing guide.             |
| 19  | Repo and release | A new repo on the Millwork template. Release with `oss-release` and the `workbench` CLI.              |
| 20  | Mode             | Autonomous to release. Draft PRs. Return with the one release command.                                |
| 21  | Notifications    | Toasts, an in-app inbox and activity feeds. All three use one notification stream. Added 2026-12-03.  |

## Quality bar for every component

Each component task is done only when all of these items are true. This is an acceptance
criterion, not a note.

1. The component has a harness that extends `ComponentHarness` from `@harnessed-ts/*`. The
   harness ships in `@dovetail-ts/test-support`.
2. All tests of the component use the harness and `@harnessed-ts/should` matchers
   (`await h.badge.should.equal('Offline')`). Tests do not use `assert.*`, `expect(...)` or
   raw DOM queries.
3. Each guide sample, README sample and demo test uses the same harnesses and matchers.
4. The component has Jig stories. The stories are live at `ember-workbench.dev/dovetail/stories/`,
   and the Jig homepage links to them.
5. The component uses Joinery components and tokens. Demos and stories use Joinery too.

The TDD rhythm applies to every behavior task. Write the test first, see it fail, then make
it pass.

## Packages

| Package                           | Contents                                                                          |
| --------------------------------- | --------------------------------------------------------------------------------- |
| `@dovetail-ts/protocol`           | Wire message types, version negotiation and codecs. No runtime dependency.        |
| `@dovetail-ts/core`               | `Connection`, `Room`, subscriptions, the optimistic ledger and the queue.         |
| `@dovetail-ts/warp-drive`         | The store feed: upsert of JSON:API documents, rebase and rollback.                |
| `@dovetail-ts/ember`              | Services, resources and the Joinery-based components.                             |
| `@dovetail-ts/notifications`      | The notification stream, the inbox model, activity feeds and the toast bridge.    |
| `@dovetail-ts/tiptap`             | Collaboration, cursors, per-user undo, history and comments for Tiptap 3.         |
| `@dovetail-ts/crdt-yjs`           | The Yjs `DocEngine`. This is the reference engine.                                |
| `@dovetail-ts/crdt-loro`          | The Loro `DocEngine`.                                                             |
| `@dovetail-ts/crdt-automerge`     | The Automerge `DocEngine`.                                                        |
| `@dovetail-ts/transport-ws`       | The WebSocket transport.                                                          |
| `@dovetail-ts/transport-sse`      | The SSE transport. It uses `parseSse` and `readText` from `@ember-marquetry/sse`. |
| `@dovetail-ts/transport-cable`    | The ActionCable transport.                                                        |
| `@dovetail-ts/transport-socketio` | The Socket.IO transport (ADR 0032).                                               |
| `@dovetail-ts/hocuspocus`         | The Hocuspocus adapter (doc sync, presence).                                      |
| `@dovetail-ts/liveblocks`         | The Liveblocks adapter (doc sync, presence, store feed).                          |
| `@dovetail-ts/partykit`           | The PartyKit and PartyServer adapter (doc sync, presence, store feed).            |
| `@dovetail-ts/supabase`           | The Supabase Realtime adapter (store feed, presence).                             |
| `@dovetail-ts/neon`               | The Neon Realtime adapter (store feed).                                           |
| `@dovetail-ts/server`             | The Node server: rooms, relay, presence, store feed, auth hooks.                  |
| `@dovetail-ts/test-support`       | Harnesses, a fake transport, a fake clock, a fake IndexedDB and a network switch. |
| `@dovetail-ts/conformance`        | The protocol conformance suite. It runs against any server URL.                   |
| `@dovetail-ts/integrations`       | Millwork, Benchdog and Lattice bindings (subpath exports).                        |
| `@dovetail-ts/inspector`          | A Switchyard inspector panel for the connection, queue and rooms.                 |
| `@dovetail-ts/skills`             | Agent skills, the same as the other Workbench tools.                              |
| `ruby/dovetail`                   | The Ruby gem: protocol, rooms and the store feed for Rack.                        |
| `ruby/dovetail-rails`             | The Rails gem: ActionCable channel, model broadcast, auth hook, generator.        |
| `python/dovetail-sync`            | The Python core: protocol, rooms, the store feed and the python-socketio adapter. |
| `python/dovetail-django`          | The Django app: a Channels consumer, the fanout, the stores and model decorators. |

## Adapter kinds

Adapters are not all the same kind. Each adapter declares the kinds that it supports.

| Kind        | Job                                                   | Example adapters                                                   |
| ----------- | ----------------------------------------------------- | ------------------------------------------------------------------ |
| `StoreFeed` | Pushes JSON:API documents and deletes into the store. | Dovetail server, Rails, Supabase, Neon, Liveblocks                 |
| `DocSync`   | Moves CRDT updates for one document between peers.    | Dovetail server, Rails, Hocuspocus, Liveblocks, PartyKit           |
| `Presence`  | Moves awareness state: user, status, cursor, typing.  | Dovetail server, Rails, Hocuspocus, Liveblocks, PartyKit, Supabase |

Hocuspocus supports Yjs only. The adapter refuses other engines with a clear error.

## CRDT capability matrix

Yjs is the reference engine and has all features. Loro and Automerge get each feature only if
their ProseMirror binding supports it. M6 verifies each cell against the current docs with
context7. The guide shows the final matrix. We do not promise parity.

| Feature         | Yjs (`y-prosemirror`)      | Loro (`loro-prosemirror`)                              | Automerge (`@automerge/prosemirror`)                                         |
| --------------- | -------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------- |
| Tiptap binding  | Yes                        | Yes (`loroBinding`, `@dovetail-ts/tiptap/loro`)        | No: `@automerge/prosemirror` 0.2 makes its own schema, not the Tiptap schema |
| Remote cursors  | Yes                        | Yes (the caret plugin of `loro-prosemirror`)           | No: no Tiptap binding                                                        |
| Per-user undo   | Yes (`UndoManager` origin) | Yes (Loro `UndoManager`: local changes, not by origin) | No: Automerge has no undo manager                                            |
| Version history | Yes (snapshots)            | Yes (native: frontiers, `forkAt`, diff)                | Yes (native: heads, `view`), engine API only                                 |
| Comment anchors | Yes (relative positions)   | Yes (Loro cursors)                                     | Yes (Automerge cursors), engine API only                                     |

Tiptap's own comments and history extensions are paid cloud features. Dovetail builds its
own versions on the `DocEngine` interface, so they work with every engine that supports them.

## Milestones

Each milestone is one branch and one draft PR, stacked on the one before it. Each milestone
ends with the full gate green: lint, types, unit tests, browser tests and conformance.

### M0: Scaffold, protocol and test support

- Make the monorepo from the Millwork template: pnpm, changesets, Vitest, the tag-triggered
  `release.yml` and `scripts/publish.mjs`.
- Add `ruby/dovetail` and `ruby/dovetail-rails` with RSpec, on the Benchdog layout.
- Write ADR 0001 (the wire protocol). It defines message types, versions, room join and
  leave, acks, errors and the store feed document shape.
- Build `@dovetail-ts/test-support`: the fake transport, the fake clock, a fake IndexedDB, a
  network switch (online, offline, slow, flaky) and the first harness base.
- The marketing demo uses the fake transport later as its in-page transport.

### M1: Connection, subscriptions and optimistic updates

- The connection life cycle is a Switchyard statechart: Idle, Connecting, Open, Reconnecting
  with backoff, Offline and Closed.
- Subscriptions push JSON:API documents into WarpDrive with `store.push`. Millwork codecs
  apply to pushed fields.
- The optimistic ledger applies local changes at once. On an ack, it rebases pending changes
  on the server state. On a reject, it rolls back and records the error.

### M2: Offline write queue

- The queue keeps writes in IndexedDB, so they stay after a reload.
- A leader tab, chosen with Web Locks, drains the queue. Other tabs get updates over a
  `BroadcastChannel`.
- Network errors retry with backoff and jitter. A 4xx reject goes to the dead-letter list.
  The UI can retry or discard each item.
- Writes that depend on an earlier write wait for it. Temporary IDs map to server IDs.

### M3: CRDT interface, Yjs and Tiptap

- Write the `DocEngine` interface: updates, state vectors, snapshots, awareness, undo scopes
  and relative positions.
- Build `@dovetail-ts/crdt-yjs`, then `@dovetail-ts/tiptap` on Tiptap 3 (the Formwright and
  Joinery packages use `@tiptap/core` 3.x). Confirm the extension names with context7
  (`extension-collaboration`, `extension-collaboration-caret`).
- Add remote cursors, per-user undo, version history (snapshot, timeline, restore) and
  anchored comment threads.
- Doc updates made offline go in the same IndexedDB store and merge when the client is online.

### M4: Presence and status components

Each item follows the quality bar above.

- `<Dovetail::AvatarStack>` with an online, away or offline dot.
- `<Dovetail::ConnectionBadge>` with the count of queued writes.
- `<Dovetail::LiveCursors>` over any container.
- `<Dovetail::Typing>`, `<Dovetail::SyncStatus>` and `<Dovetail::DeadLetters>`.
- Harnesses for each component in `@dovetail-ts/test-support`.
- Jig stories for each component and each state.

### M4.5: Notifications

One notification stream feeds three surfaces. A notification is a JSON:API resource
(`notification`) with an actor, a verb, a target, a time, and read and seen state. The server
sends it on the store feed (ADR 0004), so it goes into WarpDrive like any other record. Each
item below follows the quality bar above.

- **Stream.** The protocol (ADR 0001) gets a `notification` resource type and a per-user
  room. The Node server and the Rails gems get a `notify(user, payload)` API. The Rails gem
  adds a model concern that sends a notification after a commit. Conformance covers it.
- **Toasts.** A toast bridge shows new notifications in the Joinery `Toaster`. Dovetail does
  not make a new toast component. The bridge also shows sync events: offline, back online,
  a write in the dead-letter list and a reject that rolled back. The host chooses which
  notification types make a toast, and can mute types.
- **In-app inbox.** `<Dovetail::InboxButton>` shows the unread count. `<Dovetail::Inbox>`
  is a panel with unread and all tabs, mark as read, mark all as read, archive, and pages
  of older items. Read state is optimistic and uses the offline queue (M2), so it works
  offline. All open tabs show the same unread count.
- **Activity feeds.** `<Dovetail::ActivityFeed>` shows a live list of events for a scope:
  a record, a room, a document or a team. It groups events from the same actor and verb in a
  short time ("Ana edited 3 notes"). It gets new items live and loads older items on scroll.
  Co-edit (M3) and comments send activity events, so a document has a feed of its changes.
- **Harnesses.** `InboxHarness`, `InboxButtonHarness`, `ActivityFeedHarness` and a
  `ToastBridgeHarness` (on the Joinery `Toaster` harness) in `@dovetail-ts/test-support`.
- **Jig stories.** Stories for each surface and state: empty, unread, grouped, offline,
  load more and error.

### M5: Node server, Rails gems and conformance

- `@dovetail-ts/server` on Hono and `ws`: rooms, relay, presence, store feed, the
  `authorize` hook and a pluggable persistence interface.
- `ruby/dovetail` and `ruby/dovetail-rails`: an ActionCable channel, a model concern that
  broadcasts JSON:API documents, the `authorize` hook and a generator.
- `@dovetail-ts/conformance` runs the same scenarios against both servers in CI.

### M6: Loro and Automerge

- Build `@dovetail-ts/crdt-loro` and `@dovetail-ts/crdt-automerge`.
- Verify each cell of the capability matrix against current docs. Tests prove each claimed
  feature. The guide shows the final matrix.

### M7: Hosted adapters

- Build the Hocuspocus, Liveblocks, PartyKit, Supabase and Neon adapters.
- Each adapter has unit tests on recorded messages and an opt-in live test with an env key.

### M8: Workbench integrations

- Switchyard: the connection statechart shows in the Switchyard inspector.
- Millwork: pushed documents use Millwork codecs. Shapes roll back with the optimistic ledger.
- Benchdog: flag changes arrive through a Dovetail subscription. Approval requests and
  scheduled changes in Benchdog send notifications to the inbox.
- Lattice: live rows, and presence dots on the cells that other users edit.

### M9: Site, marketing page, guide and tutorial

- The marketing page at `ember-workbench.dev/dovetail/`. Above the fold is a live two-pane demo:
  two editors, cursors, presence and an offline toggle that queues and replays writes.
- The demo also shows a toast and an unread badge in the other pane when one pane comments.
- The guide: a tutorial (a shared notes app with an inbox and a document feed), one page for
  each feature (notifications included), the Node server and
  Rails guides, the auth hooks and a testing guide on the fake transport and the fake clock.
- Jig stories at `ember-workbench.dev/dovetail/stories/`, with a link from the Jig homepage.
- A bench card on the Workbench page in `joegaudet.github.io`, with a gem in the gem motif.

### M10: Release tooling (the `workbench` CLI)

The `workbench` CLI (`~/.claude/skills/release-workbench/workbench.mjs`) knows only npm
packages under `packages/`. `release.sh` already publishes gems from `ruby/*/*.gemspec`, but
the CLI cannot see them. Do these tasks with TDD in `workbench.test.mjs`:

- Find gems under `ruby/*/*.gemspec` on `main`, next to the npm packages.
- Show the RubyGems version of each gem in `workbench status`.
- Count a gem version that RubyGems does not list as pending work, so `release <tool>` and
  `release --all` release the tool.
- Accept a tool that has no tag yet (a first release), so `release dovetail` works for 1.0.
- Add `Dovetail` to `NAMES` only if the default name is wrong.
- Add `joegaudet/dovetail:~/dev/dovetail` to `repos.txt` when the GitHub repo exists.
- Update `SKILL.md` for the gem support.

Benchdog also has a gem in `ruby/`, so this change helps Benchdog too.

## The end state

The work stops when all milestones are on draft PRs with CI green. Then I give the user one
command for the release. Nobody merges, tags or publishes by hand.

## Changes after review (2026-12-03)

The milestones were done when a code review and a security review found faults. The fixes changed
some decisions. Each change has an ADR:

| ADR  | Change                                                                                                  |
| ---- | ------------------------------------------------------------------------------------------------------- |
| 0020 | Hardening after M4: each tab shows each write, a clean stop, early edits and `inPageServer()`.          |
| 0021 | Polish: the Rails join race, room holders, `onSessionEnd` and tests on a real WarpDrive store.          |
| 0022 | The live demo of the marketing page: a route of `test-app` on `inPageServer()`.                         |
| 0023 | Core client fixes: the join cursor, failed joins, temporary ids, doc rows of other tabs, safe presence. |
| 0024 | Server fixes: write right for doc edits, blank tokens, limits, `reset`, the SSE header, Rails order.    |
| 0025 | Client fixes: only the per-user room adds a notification, small notification writes, safe presence.     |

The color contract: a presence color is a hex color. `isHexColor` of `@dovetail-ts/core` is the
one rule: `#rgb`, `#rgba`, `#rrggbb` or `#rrggbbaa`. `readPresence` and the components use it, and
show gray (`#6b7280`) for another value. Give `#rrggbb`, because the Yjs carets of Tiptap accept
only that form. An avatar URL
of a peer must be an absolute `https:` URL. Presence names are client data: only `user.id` comes
from the server.

The protocol additions keep version 1, because an old receiver can ignore them:

- `reset: true` on the `ack` of a join, when the server cannot send each change after `since`. The
  client loads the room again.
- A partial notification in a client `write` to a per-user room: `type`, `id` and only the times
  that change.

The version rule of `docs/protocol.md` changed with them (ADR 0024): an optional field that an
old receiver can ignore is not a change of version, but it needs a conformance case.

## Additions after 1.0 (2026-12-06)

A live knowledge base app uses Dovetail from npm, and needs more features. These are additions:
they do not change a decision above. Each addition has an ADR:

| ADR  | Addition                                                                                          |
| ---- | ------------------------------------------------------------------------------------------------- |
| 0026 | Comment edit and remove: `threads.edit`, `threads.remove` (a soft delete) and `removeThread`.     |
| 0026 | `<Dovetail::Editor>`: `@extensions` after the fixed extensions, and the Tiptap `editor` yield.    |
| 0027 | The `bus` option of the Node server: more than one server process for the rooms of an app.        |
| 0028 | The Postgres stores and bus (`@dovetail-ts/server/postgres`), SSE on the bus, `nodeServer`.       |
| 0029 | `DocPersistence.compact`: merge the updates of a document into one, on memory and Postgres.       |
| 0030 | `changeDoc` and `writeDoc` on the server, `DocCache` and `IndexedDBDocCache`, `TrackedSharedMap`. |
| 0031 | `mapSource` and `boardMove` of the Lattice entry: Lattice rows on a shared map, with write back.  |

## Django and Socket.IO (accepted 2026-12-12)

The maintainer asked for a Django server and for Socket.IO on 2026-12-12. ADR 0032 has the
decisions and the facts behind them. The maintainer agreed to ADR 0032 on 2026-12-12, with the
answers below. The table shows the change to decisions 3 and 4.

| #   | Topic      | Before                                                                  | Now                                                                |
| --- | ---------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------ |
| 3   | Transports | WebSocket, SSE, Rails ActionCable and hosted providers.                 | Add Socket.IO, for the Node server and the Django server.          |
| 4   | Server     | A Node server package and a Rails gem. Both pass one conformance suite. | Add a Django server. The three servers pass one conformance suite. |

The protocol does not change, and its version stays 1. These are the new packages:

| Package                           | Contents                                                                                                            |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `@dovetail-ts/transport-socketio` | The Socket.IO transport, on `socket.io-client`.                                                                     |
| `@dovetail-ts/server/socketio`    | An entry of the server package: `attachSocketIo` puts the Node server on a Socket.IO namespace.                     |
| `python/dovetail-sync`            | The Python core, the port of the `dovetail` gem, and the adapter for python-socketio.                               |
| `python/dovetail-django`          | The Django app, the port of `dovetail-rails`: a Channels consumer, the fanout, the stores and the model decorators. |

### M11: Socket.IO for Node and the browser

- Start with a spike. Find the bytes that wait in an Engine.IO socket, for `TextSink.buffered`.
  Make sure that `dovetail:close` comes before the disconnect, on WebSocket and on long polling.
- Write the tests of `SocketIoTransport` on a fake socket first: open, `connect_error`, send,
  receive, a frame that is not valid (1007), the code of `dovetail:close`, and the code for each
  disconnect reason.
- Write the tests of `attachSocketIo` on a real `socket.io` server in the test process: one
  frame for each event, an argument that is not a string, a close with a code, the check of
  `maxHttpBufferSize`, and the stop function.
- Run the conformance cases against the Node server over Socket.IO, once with the client on
  WebSocket only and once on long polling only (`suite/node.suite.test.ts`).
- Add the item `transport-socketio` to the copy CLI, a README and a changeset.
- Guide: a Socket.IO section in `features/transports.md` and in `servers/node-server.md`.
- Site: the servers table (Node: WebSocket, SSE and Socket.IO) and `llms.txt`.
- Shared files (the maintainer): a reference in the root `tsconfig.json`, and the lockfile for
  `socket.io-client` and the dev dependency `socket.io`.

### M12: The Python core (`python/dovetail-sync`)

- Port the RSpec specs of the `dovetail` gem to pytest, one file at a time, and see each test
  fail. Then port the code. Keep the names of the Ruby code, in snake case.
- `parse` has the checks and the limits of `parseMessage`: the UTF-8 size before `json.loads`,
  the length of a name in UTF-16 units, the depth and the date-time fields.
- The asyncio rules: one send queue for each session, plain or `async` hooks, and one awareness
  sweep task.
- `dovetail_sync.socketio`, the adapter for a python-socketio `AsyncServer`, with the check of
  `max_http_buffer_size`.
- A `uv.lock` for the package, as in Scribe.
- Shared files (the maintainer): a new `scripts/python-check.sh`, the `python` step in
  `scripts/gate.mjs` and its test, uv in `ci.yml`, and `docs/gate.md`.

### M13: The Django app (`python/dovetail-django`)

- `DovetailConsumer`, the `DOVETAIL` setting, `ChannelLayerFanout`, `CacheFeedLog`,
  `ModelNotificationStore`, `ModelDocPersistence`, the migrations, `@broadcasts`, `@notifies`,
  `dovetail_django.urls` and `dovetail_django.socketio`.
- Test with pytest, pytest-django and the `WebsocketCommunicator` of Channels. Test the fanout on
  a fake channel layer: a lost relay, two relays out of order, a full wait list and the refresh
  of the groups.
- The conformance app `python/dovetail-django/conformance/` installs the fixture hooks of the
  conformance README. `suite/django-server.ts` starts it with `uv run` and Daphne.
  `suite/django.suite.test.ts` runs the cases over WebSocket and over Socket.IO.
- A run on `channels_redis` with two processes, only when `DOVETAIL_REDIS_URL` is set.

### M14: Guide, site and release

- Guide: a new page `servers/django.md`: the install, the settings, `asgi.py`, the routes, the
  hooks, the model decorators, the notification URLs, Socket.IO and more than one process.
- Guide: `servers/conformance.md`, `servers/security.md` and the tutorial server page name the
  Django server.
- Site: a Django row in the servers table (Channels WebSocket and Socket.IO). Django in the meta
  description and the lead, a `django` entry in the Servers shelf of `workbench-works-on.json`
  (`pip install dovetail-django`), and `llms.txt`.
- Release: `release-kit.json` gets `pypi` with both packages. The maintainer sets PyPI trusted
  publishing; `node scripts/release-kit/trust.mjs` prints the values. The first version is
  1.0.0, as `scribe-django`. Make sure that the `workbench` CLI shows the PyPI packages.

### Order

M11 and M12 share no file, so two agents can do them at the same time. M13 needs M12. M14 needs
M11 and M13. Each milestone is one branch and one draft PR, with the full gate green.

### Notes from the build

ADR 0032 records the choices of M12 and M13 in "Notes from the build". The main ones:

- The core closes a slow session with 1013, and keeps the relays of a room back during a join.
- Each Django session adds its groups again at each sweep, as the ADR says.
  `ChannelLayerFanout(refresh_every=…)` makes these adds less frequent.
- The conformance suite starts one Django app for each of its three runs.
- The inbox asks for `notifications` with no slash. The Django URL list answers it, and also
  `notifications/`.
- `dovetail_django.notify` takes a model instance or an identifier for `actor` and `target`, as
  `Dovetail::Rails.notify` does.
- The `workbench` CLI is not in this repository, so M14 did not check that it shows the PyPI
  packages. The maintainer checks it, and sets PyPI trusted publishing for the two projects.

### Answers of the maintainer (2026-12-12)

The maintainer agreed to ADR 0032 and to each proposal:

1. Scope: Socket.IO for the browser client, the Node server and the Django server.
2. Python layout: two packages, `dovetail-sync` and `dovetail-django`, as the gems.
3. Django transport: the Channels consumer first, and Socket.IO as an extra.
4. New dependencies: `socket.io-client`, and `socket.io` for the tests. In Python: `channels`,
   `python-socketio` (an extra), `daphne`, `pytest-django` and `pytest-asyncio`.
5. Shared files: the agents of M11 and M12 change them.
6. A Socket.IO bus for the Node server comes later, in its own ADR.
7. The PyPI names are `dovetail-sync` and `dovetail-django`.

## Open risks

- The Loro and Automerge ProseMirror bindings can be less complete than `y-prosemirror`. The
  matrix shows the truth, and the plan does not promise parity.
- Hosted providers change their APIs. Live tests are opt-in, so CI does not depend on them.
- The Neon Realtime API is new. If it has no stable client API at M7, the adapter waits for a
  1.1 release, and I tell the user.
- `channels_redis` can drop a relay or change the order of two relays (ADR 0032). The Django
  session finds a gap and connects again, so a large burst can cause reconnects. The opt-in test
  on Redis measures this before the 1.0.0 release of `dovetail-django`.
- A Socket.IO server with the default `maxHttpBufferSize` cannot carry the largest frame. The
  Socket.IO adapters refuse to attach to it, so the host finds the problem at the start.
