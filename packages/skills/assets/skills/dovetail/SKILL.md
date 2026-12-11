---
name: dovetail
description: Add Dovetail real-time and offline sync to an Ember app. Use when you configure the dovetail service (transport, getToken, store sink, queue), subscribe to live records, write optimistic changes, handle the offline queue, dead letters and room resets, or add the presence, status and notification components.
---

# Dovetail in an Ember app

Dovetail pushes server changes into the WarpDrive store, shows local changes at once, keeps
writes in an offline queue, and gives presence, notifications and live co-edit.

- Co-edit with Tiptap: the `dovetail-coedit` skill.
- The Node server and the Rails gems: the `dovetail-server` skill. The Django package
  (`dovetail-django`) and the FastAPI package (`dovetail-fastapi`) have the same hooks: read
  the Django page and the FastAPI page of the guide.
- Tests: the `dovetail-testing` skill.

Full guide: https://ember-workbench.dev/dovetail/guide/getting-started/introduction.md

## Install

Dovetail needs ember-source 6.12 or later.

```bash
pnpm add @dovetail-ts/core @dovetail-ts/warp-drive @dovetail-ts/ember @dovetail-ts/transport-ws
pnpm add yjs @tiptap/core @tiptap/pm @tiptap/starter-kit @tiptap/y-tiptap \
  @tiptap/extension-collaboration @tiptap/extension-collaboration-caret
```

The second line installs the peer dependencies of the editor of `@dovetail-ts/ember`. Add
`@dovetail-ts/notifications` for the inbox, the toasts and the activity feeds. Load the Joinery
tokens and CSS, because the components use them.

## Configure the service

Call `configure()` one time, for example in the application route. Await it before you use the
service.

```ts
import Route from '@ember/routing/route'
import { service } from '@ember/service'
import type { DovetailService } from '@dovetail-ts/ember'
import { WebSocketTransport } from '@dovetail-ts/transport-ws'
import { storeSink } from '@dovetail-ts/warp-drive'

export default class ApplicationRoute extends Route {
  @service declare dovetail: DovetailService
  @service declare store: Store
  @service declare session: Session

  async beforeModel() {
    await this.dovetail.configure({
      transport: () => new WebSocketTransport({ url: 'wss://example.com/dovetail/ws' }),
      getToken: () => this.session.token,
      user: { id: 'u1', name: 'Ana Lima', color: '#1d4ed8' },
      sink: storeSink(this.store),
    })
  }
}
```

| Option       | What it does                                                                                |
| ------------ | ------------------------------------------------------------------------------------------- |
| `transport`  | A factory. A transport opens one time only, so the connection makes a new one for each try. |
| `getToken`   | Called before each connection attempt. It can return a promise.                             |
| `user`       | `{ id, name, color, avatarUrl? }` for the avatars, pointers and carets.                     |
| `sink`       | Where the store feed goes. Without a sink, there are no writes and no queue.                |
| `queue`      | The offline write queue. The default is a `WriteQueue` on IndexedDB.                        |
| `docStorage` | Where local doc updates wait. The default is `IndexedDBDocStorage`.                         |
| `dbName`     | The IndexedDB database name. The default is `dovetail`.                                     |
| `connection` | More `Connection` options: `network`, `clock`, `heartbeatInterval`, `joinUserRoom`.         |
| `sync`       | More `SyncClient` options: `reload`, `locks`, `channel`, `lockName`, `backoff`.             |
| `presence`   | Presence timings: `awayAfter`, `typingTimeout`, `pointerThrottle`, `clock`.                 |

Rules:

- Give `getToken` when the server has an `authenticate` hook. The server refuses a missing or
  blank token. An `unauthorized` error closes the connection, and the next attempt calls
  `getToken` again, so return the newest token.
- Use a `#rrggbb` color. Other peers show gray (`#6b7280`) for a color that `isHexColor` refuses,
  and the Yjs carets accept only `#rrggbb`. Give `avatarUrl` as an absolute `https:` URL.
- Use `wss:` and `https:` URLs only. The token goes in each `hello`.

## Pick a transport

| Package                           | Class                  | Server                                     |
| --------------------------------- | ---------------------- | ------------------------------------------ |
| `@dovetail-ts/transport-ws`       | `WebSocketTransport`   | The `/ws` route of the Node server.        |
| `@dovetail-ts/transport-sse`      | `SseTransport`         | The `/sse` routes of the Node server.      |
| `@dovetail-ts/transport-socketio` | `SocketIoTransport`    | The `/socket.io` route of the Node server. |
| `@dovetail-ts/transport-cable`    | `CableTransport`       | `Dovetail::Channel` of the Rails gem.      |
| `@dovetail-ts/partykit`           | `PartySocketTransport` | A PartyKit party that runs the server.     |

```ts
import { SseTransport } from '@dovetail-ts/transport-sse'
import { CableTransport } from '@dovetail-ts/transport-cable'

// SSE: use it when a proxy blocks WebSockets. Give the same Authorization header each time.
const sse = () =>
  new SseTransport({
    url: 'https://example.com/dovetail/sse',
    headers: { Authorization: `Bearer ${session.token}` },
  })
// ActionCable, for the Rails gem. Give `consumer` in place of `url` to use the consumer of the app.
const cable = () => new CableTransport({ url: 'wss://example.com/cable' })
```

## The service state

The tracked state: `connectionState` (`idle`, `connecting`, `open`, `reconnecting`, `offline`,
`closed`), `status` (`online`, `connecting`, `reconnecting`, `offline`), `online`, `queued`,
`deadLetters`, `errors`, and the core objects `connection` and `sync`.

## Live records

The server sends JSON:API documents and deletes to a room. `subscribe(owner, room)` puts the
feed of the room in the store until `owner` is destroyed.

```ts
import Component from '@glimmer/component'
import { service } from '@ember/service'
import type { DovetailService } from '@dovetail-ts/ember'

export default class NotePage extends Component<{ Args: { id: string } }> {
  @service declare dovetail: DovetailService
  constructor(owner: unknown, args: { id: string }) {
    super(owner, args)
    this.dovetail.subscribe(this, `note:${args.id}`)
  }
}
```

- The feed sends changes, not the first state. Load the records with the API of your app first.
- Do not call `store.push` with a feed op. All server ops go through the optimistic ledger, so
  a local change that waits for its ack stays on top.
- `storeSink(store, { codec })` changes each document before the push, for example with
  Millwork codecs.

## Room resets: give reload

After a reconnect, the connection joins each room again with its last cursor. When the server
cannot send each change after that cursor, the join `ack` has `reset: true`, and the changes in
the gap are lost to the client. Give a `reload` hook so the client loads the room again:

```ts
import type { RoomReload } from '@dovetail-ts/core'

await this.dovetail.configure({
  // ...the options above
  sync: {
    reload: async (room): Promise<RoomReload> => {
      const response = await fetch(`/api/rooms/${encodeURIComponent(room)}/records`)
      return { documents: await response.json(), complete: true }
    },
  },
})
```

- The documents go through the ledger, so pending local writes stay on top.
- With `complete: true`, the client removes each record of the room feed that the documents do
  not have. A record that the feed of another subscribed room gave stays.
- Without `reload`, a reset changes only the cursor. Always give it in a real app.
- `connection.onReset(room, listener)` is the lower-level hook.

## Optimistic writes

```ts
import { tempId } from '@dovetail-ts/core'

await this.dovetail.write('note:1', {
  op: 'upsert',
  document: { data: { type: 'note', id: tempId(), attributes: { title: 'Plan' } } },
})
```

- `write(room, op)` applies the op to the store at once and puts it in the queue. An op is
  `{ op: 'upsert', document }` or `{ op: 'delete', ref: { type, id } }`.
- An `ack` rebases the waiting changes on the server document. A `reject` (4xx) rolls the change
  back, adds it to `errors`, and puts the write in the dead letters.
- Use `tempId()` when the server makes the ids. The ledger and the queue change the temporary id
  to the server id in each waiting write.
- Each tab shows each write. The server does not feed a write back to its sender, so each tab
  applies the ack.

## The offline queue and dead letters

- Writes stay in IndexedDB. One leader tab (a Web Lock) sends the queue of all tabs, one write
  at a time, in order. The page must be open: there is no Service Worker.
- A network error, `rate-limited`, or no answer in the ack timeout puts the write back in the
  queue. It goes again after a backoff with jitter.
- A 4xx reject puts the write in `deadLetters`. A write that depends on a dead letter waits.
- `retry(id)` applies the change again and sends it again.
- `discard(id)` removes the dead letter and each write that depends on it. Their changes roll
  back. Without a retry or a discard, the dependent writes wait for ever.
- Show `<Dovetail::DeadLetters />` so the user can retry or discard each write.

## Presence

For a room with no document:

```hbs
<Dovetail::Presence @room='board:1' as |presence|>
  <Dovetail::AvatarStack @presence={{presence}} @max={{4}} />
  <Dovetail::LiveCursors @presence={{presence}}>
    <MyBoard />
  </Dovetail::LiveCursors>
  <Dovetail::Typing @presence={{presence}} />
</Dovetail::Presence>
```

- In code, `dovetail.presence(owner, room)` gives a `LivePresence` with a tracked `state`
  (`{ self, peers }`), and `activity()`, `setPointer()`, `typing()`, `stopTyping()` and `set()`.
- A room has one awareness. For a room with a document, call `dovetail.doc()` before
  `dovetail.presence()`. `<Dovetail::Editor @room>` does this, and yields `editor.presence`.
- `LiveCursors` sends the local pointer. For typing, call `presence.typing()` in the input
  handler of your text field.
- Names, colors and avatars of peers are client data. Only `user.id` comes from the server.
  The components show a name only as text, a color only when `isHexColor` accepts it, and an
  avatar only from an `https:` URL. `@allowAvatarUrl` on the avatar stack sets your own policy.
- Set `--dovetail-online` and `--dovetail-away` to change the status dot colors.

## Status components

```hbs
<Dovetail::ConnectionBadge />
<Dovetail::SyncStatus />
<Dovetail::DeadLetters />
```

They read the service. Each value can come from an argument: `@state` and `@queued` on the
badge, `@status` and `@queued` on the sync status, and `@deadLetters`, `@onRetry` and
`@onDiscard` on the dead letters. In a `.gts` file, import them from `@dovetail-ts/ember`
(`ConnectionBadge`, `SyncStatus`, `DeadLetters`, `AvatarStack`, `Typing`, `LiveCursors`,
`Presence`).

## Audit trail

The server records who did what to a record, and the members of the audit room
(`audit:<type>:<id>`) see each event. An event is an `audit-event` resource in the store feed.
The events of a record are a hash chain, and the value of a secret field is `[redacted]`.

- Rails: `rails generate dovetail:audit`, then `audits_dovetail` in the model, and
  `Dovetail::Rails::Current.actor = current_user` in a `before_action`.
- Django: `"dovetail_django.audit.ActorMiddleware"` after the authentication middleware, then
  `@audit.audits()` of `dovetail_django.audit` on the model.
- Node: `auditTrail(server, { store })` of `@dovetail-ts/server`, then
  `audit.record({ action: 'updated', actor, target, changes: { title: ['Plan', 'Plan B'] } })`.
- Ember: `audit = this.dovetail.audit(this, room)`, then
  `<Dovetail::AuditTrail @events={{this.audit.events}} @broken={{this.audit.broken}} />`.
- `verify(target)` on the server checks the chain of a record.

## Record locks and field presence

For a record that one user edits at a time, the server keeps a lock, and the members of the
lock room (`lock:<type>:<id>`) see who has it. A lock is a `record-lock` resource in the store
feed. It lasts 30 seconds, and the client of the holder renews it.

- Rails: `mount Dovetail::Rails.app => "/dovetail"` serves `POST /dovetail/locks`. Before a
  write, call `Dovetail::Rails.lock!(record, current_user)`. It raises `Dovetail::Rails::Locked`.
- Django: the ASGI app serves `POST /dovetail/locks`. Before a write, call
  `locks.require(record, request.user)` of `dovetail_django.locks`. It raises `locks.Locked`.
- Node: `const locks = recordLocks(server)` of `@dovetail-ts/server`, then mount
  `request => locks.fetch(request)` at `/dovetail/locks`. Before a write, check
  `await locks.heldBy(target, user)`.
- Ember: `recordLocks: { url: '/dovetail/locks' }` in `configure()`, then
  `lock = this.dovetail.recordLock(this, { type: 'note', id })` and
  `<Dovetail::RecordLock @lock={{this.lock}} />`. Enable the form with `lock.isMine`.
- The lock in the browser is a help for the user. The server must check the lock.
- Field presence needs no server code: `{{presenceField this.presence "title"}}` on the input,
  and `<Dovetail::FieldPresence @presence={{this.presence}} @field="title" />` next to its label.

## Comments

Each record of each type can have comments: threads with one level of replies, mentions, and
resolved threads. A comment is a `comment` resource in the store feed, in the room
`comments:<type>:<id>`. A mention and a reply make a notification.

- Rails: `bin/rails generate dovetail:comments`, then `db:migrate`. `Dovetail::Rails.app` serves
  `POST /dovetail/comments`. From code:
  `Dovetail::Rails.comments.create(target: record, author: user, body: "...")`.
- Django: `manage.py migrate`. The ASGI app serves `POST /dovetail/comments`. From code:
  `comments.create(record, user, "...")` of `dovetail_django.comments`.
- Node: `const comments = recordComments(server, { store })` of `@dovetail-ts/server`, then
  mount `request => comments.fetch(request)` at `/dovetail/comments`.
- Ember: `comments: { url: '/dovetail/comments' }` in `configure()`, then
  `comments = this.dovetail.comments(this, { type: 'note', id })` and
  `<Dovetail::Comments @comments={{this.comments}} @people={{this.people}} />`.
- The `authorize` hook decides who reads (`join`) and who writes (`write`) the comment room.
- Only the author changes and deletes a comment, or a user of the `canModerate` rule.

## Streamed AI responses

The server reads the stream of a model, and the members of a room see the text as it comes. A
response is an `ai-response` resource in the store feed. The module calls no provider: the
code of the app reads the stream and gives each piece of text to the response.

- Node: `const ai = aiResponses(server)` of `@dovetail-ts/server`, then
  `ai.stream({ rooms, model, requester: user }, async response => { response.append(text) })`.
  Give `response.signal` to the call of the provider. Mount `request => ai.fetch(request)` at
  `/dovetail/ai`.
- Rails: `Dovetail::Rails.ai.stream(rooms:, model:, requester:) { |response| response << text }`.
  `Dovetail::Rails.app` serves `POST /dovetail/ai`.
- Django: `async with ai.astream(rooms=..., model=..., requester=user) as response:` and
  `await response.append(text)`, of `dovetail_django.ai`. Sync code uses `ai.stream`.
- Ember: `ai: { url: '/dovetail/ai' }` in `configure()`, then
  `answers = this.dovetail.aiResponses(this, room)` and, for each of `answers.responses`,
  `<Dovetail::AiResponse @response={{response}} @onCancel={{fn this.answers.cancel response.id}} />`.
- The user that asked can stop a response, or a user of the `canCancel` rule. After a cancel,
  `append` raises (Ruby, Python) or `response.signal` aborts (Node).
- A message of a response in work has only the new text (`delta`). `mergeAiResponse` of
  `@dovetail-ts/protocol` puts the text together, and `LiveAiResponses` uses it.
- Show the text as text, never as HTML.

## Webhook inbox and outbox

The inbox takes the signed webhooks of other services, each one only once. The outbox sends
the webhooks of the app, signed as Standard Webhooks, and tries again after a failure. A
delivery is a `webhook-delivery` resource in the store feed, in the room `webhooks`. It never
has the body or a secret.

- Node: `const hooks = webhooks(server, { canManage })` of `@dovetail-ts/server`, then
  `hooks.source('stripe', { verify: stripeWebhook(secret), handle })`,
  `hooks.endpoint('crm', { url, secret })` and `await hooks.send('crm', { event, payload })`.
  Mount `hooks.receive(source, request)` at `/dovetail/webhooks/:source` and `hooks.fetch` at
  `/dovetail/webhooks`. Call `hooks.resume()` when the process starts.
- Rails: `rails generate dovetail:webhooks`, then
  `Dovetail::Rails.webhooks.source("stripe", verify: Dovetail::Webhooks::Signature.stripe(secret)) { |webhook| }`
  and `Dovetail::Rails.webhooks.deliver("crm", event:, payload:)`. Each attempt is an
  ActiveJob job. `Dovetail::Rails.app` serves the routes.
- Django: `DOVETAIL["WEBHOOKS"]` with `SOURCES` and `ENDPOINTS`, then
  `webhooks.send("crm", event=..., payload=...)` of `dovetail_django.webhooks`. Run the worker
  `manage.py dovetail_webhooks`.
- Ember: `webhooks: { url: '/dovetail/webhooks' }` in `configure()`, then
  `webhooks = this.dovetail.webhooks(this)` and
  `<Dovetail::WebhookLog @deliveries={{this.webhooks.deliveries}} @onRetry={{this.webhooks.retry}} />`.
- The inbox endpoint must read the body as the sender sent it. Do not parse it before.
- The outbox sends only to a public `https` URL by default. The rule reads the host name only.
- No user can ask for a retry until the host gives the `canManage` rule.

## Live dashboard tiles

The server sets the numbers of a dashboard, and the users who look at it see each change. A
tile is a `tile` resource in the store feed, in the room `dashboard:<name>`. The app pushes
each value: the board does not read a database.

- Node: `const board = tiles(server)` of `@dovetail-ts/server`, then
  `await board.set('orders', { dashboard: 'sales', label: 'Orders today', value: 1204 })`,
  `await board.increment('orders')` and `await board.set('latency', { value: 840, status: 'warn' })`.
- Rails: `Dovetail::Rails.tiles.set("orders", dashboard: "sales", label: "Orders today", value: 1204)`
  and `Dovetail::Rails.tiles.increment("orders")`. The tiles are in `Rails.cache`.
- Django: `tiles.set("orders", dashboard="sales", label="Orders today", value=1204)` and
  `tiles.increment("orders")` of `dovetail_django.tiles` (`aset`, `aincrement` in async code).
- Ember: `board = this.dovetail.tiles(this, tileRoom('sales'))` and
  `<Dovetail::TileGrid @tiles={{this.board.tiles}} />`. `@format` gives the text of a number.
- A tile sends at most one message in each second, and the last value always goes out.
- `previous` and `status` come from the app. The tile shows the change from `previous`.
- With a shared cache, `increment` from two processes at one instant can lose a change. For an
  exact counter, count in the database and call `set`.
- Each number is also a point of the OpenTelemetry gauge `dovetail.tile.value`.

## Support chat

A customer writes to the support team from the app, and an agent answers from an inbox. A
conversation is a `support-conversation` resource and a message is a `support-message` resource
in the store feed. A customer is a user that the server authenticated.

- Node: `const support = supportChat(server, { isAgent: user => user.staff })` of
  `@dovetail-ts/server`, and `app.post('/dovetail/support', c => support.fetch(c.req.raw))`.
- Rails: `rails generate dovetail:support`, `db:migrate`, and
  `config.support_agent = ->(user) { user.staff? }` in the initializer. `Dovetail::Rails.support`
  is the desk (`send_message` sends).
- Django: `migrate`, and `DOVETAIL["SUPPORT"] = {"IS_AGENT": lambda user: user.is_staff}`.
  `dovetail_django.support` has `start`, `send`, `close` (`astart`, `asend` in async code). Set
  `NAME_OF`, because the Django `User` has no `name`.
- Ember: `support: { url: '/dovetail/support' }` in `configure()`. A customer:
  `chat = this.dovetail.support(this)` and `<Dovetail::SupportChat @chat={{this.chat}} />`. An
  agent: `inbox = this.dovetail.supportInbox(this)` and
  `<Dovetail::SupportInbox @inbox={{this.inbox}} />`.
- The desk protects the rooms `support-inbox` and `support:<id>` with a room guard
  (`server.guard(rule)`): only an agent joins them. The `authorize` hook does not have to know
  them.
- A customer has one open conversation. The first agent that answers gets it.
- The desk sends no email: `onMessage` (`support_on_message`, `ON_MESSAGE`) gets each message.

## Live job status

For work that takes a long time (an export, an import, a scan), the server tracks a job, and
the members of a room see its state and its progress. A job is a `job` resource in the store
feed.

- Node: `trackJobs(server)` of `@dovetail-ts/server`, then
  `jobs.run({ name: 'export', rooms: userRoom(user.id) }, async job => { job.progress(5, 20) })`.
- Rails: `include Dovetail::Rails::TracksJob` in an ActiveJob job, then
  `tracks_dovetail rooms: ->(job) { "user:#{job.arguments.first}" }`. In `perform`, call
  `dovetail_job.progress(done, total)`.
- Django: `@jobs.tracked(rooms=lambda user_id: f"user:{user_id}")` of `dovetail_django.jobs` on
  the function. In it, call `jobs.current().progress(done, total)`.
- Ember: `jobs = this.dovetail.jobs(this, room)`, then `<Dovetail::JobList @jobs={{this.jobs.jobs}} />`.
  `<Dovetail::JobProgress @job={{job}} />` shows one job.
- Each member of the room reads the job. Use the per-user room for the work of one user, and put
  no secret in the name, the message, the log or the result.

## Notifications

The server sends each notification to the per-user room `user:<id>`. Make the inbox first, wrap
the store sink with it, then connect it to the sync client:

```ts
import { NotificationInbox } from '@dovetail-ts/notifications'
import { storeSink } from '@dovetail-ts/warp-drive'

const inbox = new NotificationInbox({
  userId: user.id,
  url: 'https://sync.example.com', // the base of the HTTP routes of the server
  getToken: () => session.token,
})
await dovetail.configure({
  transport,
  getToken: () => session.token,
  user,
  sink: inbox.sink(storeSink(store)),
})
const stop = dovetail.sync ? inbox.connect(dovetail.sync) : () => {}
```

- The inbox must wrap the sink. The server does not send a write back to its sender, so the
  local "mark as read" reaches the inbox only through the ledger and the sink.
- Give `getToken` to the inbox too. It sends `Authorization: Bearer <token>` with each request.
- On Rails, mount the routes at `/dovetail/notifications` and give the inbox `url: '/dovetail'`.
- `markRead(id)` and `archive(id)` are optimistic writes, so they queue offline.
- Give `describe` to show names. The default text uses the ids.

```gts
import { Toaster } from '@ember-joinery/ember'
import { ActivityFeed, Inbox, InboxButton, ToastBridge } from '@dovetail-ts/notifications'

<template>
  <InboxButton @inbox={{inbox}} {{on 'click' this.open}} />
  <Inbox @inbox={{inbox}} />
  <Toaster />
  <ToastBridge @inbox={{inbox}} @client={{client}} @mute={{array 'assigned'}} />
  <ActivityFeed @events={{this.events}} @scope={{hash type='note' id='1'}} />
</template>
```

- `ToastBridge` shows new notifications and the sync events `offline`, `online`, `dead-letter`
  and `rollback` in the Joinery `Toaster`. `@types` picks the verbs, and `@mute` hides verbs and
  sync events. Without Ember, call `bridgeToasts`.
- `ActivityFeed` groups the events of one actor and one verb. Give it
  `notificationActivity(inbox.items)`, or the `events` of an `ActivityLog`.

## Without Ember

`Connection`, `SyncClient`, `WriteQueue`, `openDovetailDB`, `PresenceRoom` and `DocSession` of
`@dovetail-ts/core` do the same work. The service makes them for you. Read
https://ember-workbench.dev/dovetail/guide/features/connection.md.

## Hosted providers

Hocuspocus, Liveblocks, PartyKit and Supabase have adapters. Hocuspocus, Liveblocks and PartyKit
sync Yjs documents only. The Neon adapter waits for a later release. Read
https://ember-workbench.dev/dovetail/guide/features/hosted-adapters.md.
