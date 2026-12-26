# @dovetail-ts/protocol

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

## 2.4.0

No changes in this release.

## 2.3.1

No changes in this release.

## 2.3.0

### Minor Changes

- f755bb5: Add the `signal` frame (protocol version 2, ADR 0033). A server speaks version 2 only with the
  new `signals` option, and relays a signal to one peer in the same room. The new `iceServers`
  option puts STUN and TURN servers in `welcome`, and `turnCredentials` makes TURN REST
  credentials. `Connection` gets `signal`, `canSignal` and `iceServers`. The conformance package
  gets `signalCases()`.

## 2.2.0

No changes in this release.

## 2.1.0

No changes in this release.

## 2.0.1

No changes in this release.

## 2.0.0

No changes in this release.

## 1.1.2

### Patch Changes

- cd78b04: The homepage and the docs links are now on https://ember-workbench.dev/.

## 1.1.1

No changes in this release.

## 1.1.0

No changes in this release.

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
