# @dovetail-ts/ember

## 2.5.0

### Minor Changes

- 7d98990: Streamed AI responses (ADR 0038): the members of a room see the text of a model while the model
  writes it, and the user that asked can stop it.

  - `@dovetail-ts/protocol` has the `ai-response` resource: `AiResponseResource`, `aiRoom`,
    `isAiResponse`, `isAiFinished` and `mergeAiResponse`.
  - `@dovetail-ts/server` has `aiResponses(server)`, with `start`, `stream`, `cancel`, `get` and
    `fetch` (the HTTP endpoint), the `AiStore` interface and `MemoryAiStore`.
  - `@dovetail-ts/ember` has `dovetail.aiResponses(owner, rooms)` (`LiveAiResponses`) and
    `<Dovetail::AiResponse>`.
  - `@dovetail-ts/test-support` has `AiResponseHarness`.

  The `dovetail` gem has `Dovetail::Ai::Responses` and `Dovetail::AiApp`. The `dovetail-rails` gem
  has `Dovetail::Rails.ai` and the `/ai` route of `Dovetail::Rails.app`. `dovetail-sync` has
  `dovetail_sync.ai` and the `/ai` route of `DovetailASGI`, and `dovetail-django` has
  `dovetail_django.ai`.

- 7d98990: Audit trail (ADR 0035): the members of a room see who did what to a record, and when.

  - `@dovetail-ts/protocol` has the `audit-event` resource: `AuditResource`, `auditRoom`,
    `auditCanonical` and `isAuditEvent`.
  - `@dovetail-ts/server` has `auditTrail(server)`, with `record`, `list` and `verify`, the
    `AuditStore` interface and `MemoryAuditStore`.
  - `@dovetail-ts/ember` has `dovetail.audit(owner, rooms)` (`LiveAudit`) and
    `<Dovetail::AuditTrail>`.
  - `@dovetail-ts/test-support` has `AuditTrailHarness` and `AuditEventHarness`.

  The `dovetail` gem has `Dovetail::Audit::Trail`. The `dovetail-rails` gem has `audits_dovetail`,
  `Dovetail::Rails.audit` and the generator `dovetail:audit`. `dovetail-sync` has
  `dovetail_sync.audit`, and `dovetail-django` has `dovetail_django.audit` with `audits` and
  `ActorMiddleware`.

- 7d98990: Comments on any record (ADR 0037): threads, replies, mentions with notifications, and resolved
  threads.

  - `@dovetail-ts/protocol` has the `comment` resource: `CommentResource`, `commentRoom`,
    `isComment`, `COMMENT_ACTIONS`, `COMMENT_MAX_BODY` and `COMMENT_MAX_MENTIONS`.
  - `@dovetail-ts/server` has `recordComments(server)`, with `create`, `edit`, `remove`,
    `resolve`, `reopen`, `list` and `fetch` (the HTTP endpoint), the `CommentStore` interface,
    `MemoryCommentStore` and `CommentError`.
  - `@dovetail-ts/ember` has `dovetail.comments(owner, target)` (`LiveComments`),
    `<Dovetail::Comments>` and `mentionsIn`.
  - `@dovetail-ts/test-support` has `CommentsHarness`, `CommentThreadHarness` and
    `CommentHarness`.

  The `dovetail` gem has `Dovetail::Comments::Board` and `Dovetail::CommentsApp`. The
  `dovetail-rails` gem has `Dovetail::Rails.comments`, the `dovetail:comments` generator and the
  `/comments` route of `Dovetail::Rails.app`. `dovetail-sync` has `dovetail_sync.comments` and the
  `/comments` route of `DovetailASGI`, and `dovetail-django` has `dovetail_django.comments` and
  migration 0003.

- 7d98990: Live job status (ADR 0034): the members of a room see how far a long piece of work is.

  - `@dovetail-ts/protocol` has the `job` resource: `JobResource`, `JOB_STATES`, `jobRoom`,
    `isFinished` and `isJob`.
  - `@dovetail-ts/server` has `trackJobs(server)`, with `start`, `run` and `attach`, and
    `server.snapshot(provider)`: a provider gives the state of a room to a member that joins.
  - `@dovetail-ts/ember` has `dovetail.jobs(owner, rooms)` (`LiveJobs`), `<Dovetail::JobList>` and
    `<Dovetail::JobProgress>`.
  - `@dovetail-ts/test-support` has `JobListHarness` and `JobProgressHarness`.

  The `dovetail` gem has `Dovetail::Jobs::Tracker` and `server.snapshot`. The `dovetail-rails` gem
  has `Dovetail::Rails.jobs` and `Dovetail::Rails::TracksJob` for ActiveJob. `dovetail-sync` has
  `dovetail_sync.jobs`, and `dovetail-django` has `dovetail_django.jobs` with `tracked`.

- 7d98990: Record locks and field presence (ADR 0036): one user edits a record at a time, and each user
  sees who is in each form field.

  - `@dovetail-ts/protocol` has the `record-lock` resource: `LockResource`, `lockId`, `lockRoom`,
    `isLock` and `LOCK_ACTIONS`.
  - `@dovetail-ts/server` has `recordLocks(server)`, with `acquire`, `release`, `takeOver`,
    `heldBy` and `fetch` (the HTTP endpoint), the `LockStore` interface and `MemoryLockStore`. The
    server has `allows(user, room, action)`.
  - `@dovetail-ts/ember` has `dovetail.recordLock(owner, target)` (`LiveLock`),
    `<Dovetail::RecordLock>`, `<Dovetail::FieldPresence>`, the `presenceField` modifier and
    `fieldPeople`.
  - `@dovetail-ts/test-support` has `RecordLockHarness`, `FieldPresenceHarness` and
    `PresenceFieldHarness`.

  The `dovetail` gem has `Dovetail::Locks::Keeper` and `Dovetail::LocksApp`. The `dovetail-rails`
  gem has `Dovetail::Rails.locks`, `Dovetail::Rails.lock!` and the `/locks` route of
  `Dovetail::Rails.app`. `dovetail-sync` has `dovetail_sync.locks` and the `/locks` route of
  `DovetailASGI`, and `dovetail-django` has `dovetail_django.locks`.

- 7d98990: Support chat (ADR 0041): a customer writes to the support team from the app, and an agent
  answers from an inbox.

  - `@dovetail-ts/protocol` has the `support-conversation` and `support-message` resources:
    `isSupportConversation`, `isSupportMessage`, `supportRoom`, `isSupportRoom` and
    `SUPPORT_INBOX_ROOM`.
  - `@dovetail-ts/server` has `supportChat(server, { isAgent })`, with `start`, `send`, `close`,
    `reopen`, `assign`, `read` and `fetch` (the HTTP endpoint), the `SupportStore` interface and
    `MemorySupportStore`. It also has room guards: `server.guard(rule)` decides a join or a write
    before the `authorize` hook of the host.
  - `@dovetail-ts/ember` has `dovetail.support(owner)` (`LiveSupport`),
    `dovetail.supportInbox(owner)` (`LiveSupportInbox`), `<Dovetail::SupportChat>` and
    `<Dovetail::SupportInbox>`.
  - `@dovetail-ts/test-support` has `SupportChatHarness`, `SupportMessageHarness` and
    `SupportInboxHarness`.

  The `dovetail` gem, the `dovetail-rails` gem, `dovetail-sync` and `dovetail-django` have the
  same support desk and the room guards.

  Fix: a change that the server published while it read the snapshot of a member that joins could
  be lost under the older snapshot. The server now sends such a change after the snapshot. The
  Ruby and Python servers have the same fix.

- 7d98990: Live dashboard tiles (ADR 0040): the server sets the numbers of a dashboard, and the users who
  look at it see each change.

  - `@dovetail-ts/protocol` has the `tile` resource: `TileResource`, `isTile`, `tileRoom` and
    `tileDelta`.
  - `@dovetail-ts/server` has `tiles(server)`, with `set`, `increment`, `remove`, `get`, `list`
    and `flush`, the `TileStore` interface and `MemoryTileStore`. Each number is also a point of
    the OpenTelemetry gauge `dovetail.tile.value`.
  - `@dovetail-ts/ember` has `dovetail.tiles(owner, rooms)` (`LiveTiles`), `<Dovetail::TileGrid>`,
    `<Dovetail::Tile>`, `formatTileValue` and `sparkline`.
  - `@dovetail-ts/test-support` has `TileGridHarness` and `TileHarness`.

  The `dovetail` gem has `Dovetail::Tiles::Board`. The `dovetail-rails` gem has
  `Dovetail::Rails.tiles`, with the tiles in `Rails.cache`. `dovetail-sync` has
  `dovetail_sync.tiles`, and `dovetail-django` has `dovetail_django.tiles`.

- 7d98990: Webhook inbox and outbox (ADR 0039): the app takes the signed webhooks of other services only
  once, sends its own with retries, and the members of a room see each delivery live.

  - `@dovetail-ts/protocol` has the `webhook-delivery` resource: `WebhookDeliveryResource`,
    `isWebhookDelivery`, `isWebhookFinished` and `webhookUrlLabel`.
  - `@dovetail-ts/server` has `webhooks(server)`, with `source`, `endpoint`, `receive`, `send`,
    `retry`, `get`, `resume` and `fetch` (the HTTP endpoint), the `WebhookStore` interface and
    `MemoryWebhookStore`, and the signatures `signWebhook`, `standardWebhook`, `githubWebhook`
    and `stripeWebhook`.
  - `@dovetail-ts/ember` has `dovetail.webhooks(owner, rooms)` (`LiveWebhooks`) and
    `<Dovetail::WebhookLog>`.
  - `@dovetail-ts/test-support` has `WebhookLogHarness` and `WebhookDeliveryHarness`.

  The `dovetail` gem has `Dovetail::Webhooks::Hub` and `Dovetail::WebhooksApp`. The
  `dovetail-rails` gem has `Dovetail::Rails.webhooks`, the generator `dovetail:webhooks` and the
  `/webhooks` routes of `Dovetail::Rails.app`. `dovetail-sync` has `dovetail_sync.webhooks` and
  the `/webhooks` routes of `DovetailASGI`, and `dovetail-django` has `dovetail_django.webhooks`,
  a migration and the command `dovetail_webhooks`.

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
  - @dovetail-ts/tiptap@2.5.0
  - @dovetail-ts/crdt@2.5.0
  - @dovetail-ts/crdt-yjs@2.5.0

## 2.4.0

### Patch Changes

- Updated dependencies [5c4cc21]
- Updated dependencies [c2907f9]
  - @dovetail-ts/core@2.4.0
  - @dovetail-ts/tiptap@2.4.0
  - @dovetail-ts/warp-drive@2.4.0
  - @dovetail-ts/crdt@2.4.0
  - @dovetail-ts/crdt-yjs@2.4.0
  - @dovetail-ts/protocol@2.4.0

## 2.3.1

### Patch Changes

- @dovetail-ts/core@2.3.1
  - @dovetail-ts/crdt@2.3.1
  - @dovetail-ts/crdt-yjs@2.3.1
  - @dovetail-ts/protocol@2.3.1
  - @dovetail-ts/tiptap@2.3.1
  - @dovetail-ts/warp-drive@2.3.1

## 2.3.0

### Patch Changes

- Updated dependencies [f755bb5]
  - @dovetail-ts/protocol@2.3.0
  - @dovetail-ts/core@2.3.0
  - @dovetail-ts/warp-drive@2.3.0
  - @dovetail-ts/tiptap@2.3.0
  - @dovetail-ts/crdt@2.3.0
  - @dovetail-ts/crdt-yjs@2.3.0

## 2.2.0

### Patch Changes

- @dovetail-ts/core@2.2.0
  - @dovetail-ts/crdt@2.2.0
  - @dovetail-ts/crdt-yjs@2.2.0
  - @dovetail-ts/protocol@2.2.0
  - @dovetail-ts/tiptap@2.2.0
  - @dovetail-ts/warp-drive@2.2.0

## 2.1.0

### Minor Changes

- 4e00c07: A Lattice data source on a shared map (Kiln Tracker WI-28).

  - `@dovetail-ts/integrations/lattice`: `mapSource(map, { rowOf, valueOf, compare, origin })`
    gives the entries of a shared map to a Lattice grid, list, board or timeline. Each change of
    the map goes to the subscribers as a transaction. `mutate` and `update` write each edit back
    into the map. `boardMove(source, { lane, rank })` is the `@onMove` of a `LatticeBoard`.
  - `@dovetail-ts/ember`: `TrackedSharedMap.onChange`, so a tracked map is a shared map for
    `mapSource`.

- a00a8c5: Server writes, a local cache and a tracked map (Kiln Tracker WI-27).

  - `@dovetail-ts/server`: `changeDoc(room, doc, engine, change)` and `writeDoc(room, doc, update)`
    change a document with the `server` origin. The server stores the update and relays it to the
    room and to the other servers.
  - `@dovetail-ts/crdt`: the `DocCache` interface and `MemoryDocCache`.
  - `@dovetail-ts/core`: `IndexedDBDocCache` and `openDocCacheDB`, in a database of its own
    (`dovetail-cache`). The database `dovetail` does not change. A `DocSession` with a `cache`
    applies the last snapshot before the sync.
  - `@dovetail-ts/ember`: `TrackedSharedMap`, and the `docCache` option of the service.

### Patch Changes

- Updated dependencies [a00a8c5]
  - @dovetail-ts/crdt@2.1.0
  - @dovetail-ts/core@2.1.0
  - @dovetail-ts/crdt-yjs@2.1.0
  - @dovetail-ts/tiptap@2.1.0
  - @dovetail-ts/warp-drive@2.1.0
  - @dovetail-ts/protocol@2.1.0

## 2.0.1

### Patch Changes

- 5314164: The editor sample in the README uses the Joinery `Button`, not a raw `<button>`.
- 684bc13: Show the built-in strings through a msgid translator.

  - Each string that the components show is now in `messages`, in the msgid shape (`id`, `message`, `plural`). The packages export it from the root and from `./messages`.
  - When the app registers a translator as `translator:main`, the components and the toast bridge show its text. Without a translator, they show English, as before.
  - `connectionLabel`, `syncStatus`, `typingText`, `describeWrite`, `describeError` and `bridgeToasts` take an optional translate function.
  - `InboxHarness` finds the Unread and All tabs by a test id, so it works with a translator.
  - The packages follow the msgid contract: they declare the `Message` and `Translator` types and format English themselves. They have no runtime dependency on `msgid`.
  - `@dovetail-ts/test-support` has a `StringsHarness` that finds built-in strings that did not go through the msgid pseudo-locale translator.
  - The `dovetail-testing` skill lists `StringsHarness`.

- Updated dependencies [a939e94]
  - @dovetail-ts/tiptap@2.0.1
  - @dovetail-ts/core@2.0.1
  - @dovetail-ts/crdt@2.0.1
  - @dovetail-ts/crdt-yjs@2.0.1
  - @dovetail-ts/protocol@2.0.1
  - @dovetail-ts/warp-drive@2.0.1

## 2.0.0

### Patch Changes

- Updated dependencies [08954be]
- Updated dependencies [08954be]
  - @dovetail-ts/crdt@2.0.0
  - @dovetail-ts/crdt-yjs@2.0.0
  - @dovetail-ts/core@2.0.0
  - @dovetail-ts/tiptap@2.0.0
  - @dovetail-ts/warp-drive@2.0.0
  - @dovetail-ts/protocol@2.0.0

## 1.1.2

### Patch Changes

- cd78b04: The homepage and the docs links are now on https://ember-workbench.dev/.
- Updated dependencies [cd78b04]
  - @dovetail-ts/core@1.1.2
  - @dovetail-ts/crdt-yjs@1.1.2
  - @dovetail-ts/crdt@1.1.2
  - @dovetail-ts/protocol@1.1.2
  - @dovetail-ts/tiptap@1.1.2
  - @dovetail-ts/warp-drive@1.1.2

## 1.1.1

### Patch Changes

- @dovetail-ts/core@1.1.1
  - @dovetail-ts/crdt@1.1.1
  - @dovetail-ts/crdt-yjs@1.1.1
  - @dovetail-ts/protocol@1.1.1
  - @dovetail-ts/tiptap@1.1.1
  - @dovetail-ts/warp-drive@1.1.1

## 1.1.0

### Minor Changes

- 493673e: `<Dovetail::Editor>` takes `@extensions`, a list of Tiptap extensions of the app. The editor adds them after StarterKit and the Dovetail extension, and they cannot replace these two. The block gets `editor`, the Tiptap editor, next to `presence` and `features`. It is undefined until the editor starts with the doc session. `EditorHarness.marked(id)` gives the text of each element of the content with the `data-test-<id>` attribute, for the marks and the decorations of an extension. The `dovetail-coedit` skill shows the new argument and the new yield.

### Patch Changes

- Updated dependencies [493673e]
- Updated dependencies [26bccab]
  - @dovetail-ts/tiptap@1.1.0
  - @dovetail-ts/core@1.1.0
  - @dovetail-ts/warp-drive@1.1.0
  - @dovetail-ts/crdt@1.1.0
  - @dovetail-ts/crdt-yjs@1.1.0
  - @dovetail-ts/protocol@1.1.0

## 1.0.1

### Patch Changes

- 21b3dbf: Publish through OIDC trusted publishing only, with the Ember Workbench release kit. Each version from this release on has npm provenance.
- Updated dependencies [21b3dbf]
  - @dovetail-ts/core@1.0.1
  - @dovetail-ts/crdt-yjs@1.0.1
  - @dovetail-ts/crdt@1.0.1
  - @dovetail-ts/protocol@1.0.1
  - @dovetail-ts/tiptap@1.0.1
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
  - @dovetail-ts/crdt-yjs@1.0.0
  - @dovetail-ts/crdt@1.0.0
  - @dovetail-ts/protocol@1.0.0
  - @dovetail-ts/tiptap@1.0.0
  - @dovetail-ts/warp-drive@1.0.0
