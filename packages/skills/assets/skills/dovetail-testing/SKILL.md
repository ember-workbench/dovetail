---
name: dovetail-testing
description: Test an app that uses Dovetail with @dovetail-ts/test-support. Use when you write a test for Dovetail components, live records, writes, the offline queue, presence, notifications or co-edit, with inPageServer, FakeHub, NetworkSwitch, FakeClock, the harnesses and the @harnessed-ts/should matchers.
---

# Test Dovetail

Each component test uses a harness of `@dovetail-ts/test-support` and the
`@harnessed-ts/should` matchers:

```ts
await badge.state.should.equal('offline')
```

- Do not use `assert`, `expect` or raw DOM queries in a component test. Await each `should`.
- `harness.<method>.should` calls the method when the check runs.
- Plain logic with no UI (a reducer, a codec) can use the assertions of your test runner.

Full guide: https://ember-workbench.dev/dovetail/guide/testing/test-support.md and
https://ember-workbench.dev/dovetail/guide/testing/harnesses.md

```bash
pnpm add -D @dovetail-ts/test-support @harnessed-ts/core @harnessed-ts/ember @harnessed-ts/should
```

## The fakes

| Part                   | Package                       | Use it for                                                               |
| ---------------------- | ----------------------------- | ------------------------------------------------------------------------ |
| `inPageServer()`       | `@dovetail-ts/server/browser` | A real server and its transports in the page, with an online switch.     |
| `FakeHub`              | `@dovetail-ts/test-support`   | An in-page transport hub, with the slow and flaky modes.                 |
| `NetworkSwitch`        | `@dovetail-ts/test-support`   | `online`, `offline`, `slow` (`latency`) or `flaky` (`dropRate`, `seed`). |
| `FakeClock`            | `@dovetail-ts/test-support`   | Timers that move only on `tick(ms)` or `runAll()`.                       |
| `installFakeIndexedDB` | `@dovetail-ts/test-support`   | An in-memory IndexedDB for queue tests on Node.                          |
| `DovetailHarness`      | `@dovetail-ts/test-support`   | The base of the harnesses. `DovetailHarness.at(env, selector)`.          |

- App code (a demo, a story) imports `inPageServer` from `@dovetail-ts/server/browser`. The lint
  rule `ember/no-test-support-import` refuses test-support in `app/`.
- `inPageServer(options)` takes the options of `createDovetailServer` (`authenticate`,
  `handleWrite`, ...). It gives `server`, `connect` and `network`.
  `page.network.set('offline')` closes the open transports.
- With `FakeHub`, the device and the server have separate networks. Give the client
  `ALWAYS_ONLINE` and set the hub `NetworkSwitch` to `offline` to show a server that is down.
- Give a `FakeClock` as the `clock` of the connection, the presence room, the sync client or the
  server. An open connection always has a heartbeat timer, so use `heartbeatInterval: 0` with
  `runAll()`, or use `tick`.
- On Node, call `installFakeIndexedDB()` in `beforeEach`, and call the function that it returns
  in `afterEach`.

## Set up a rendering test

```ts
import type Owner from '@ember/owner'
import { configure } from '@harnessed-ts/core'
import { LOCAL_LOCKS } from '@dovetail-ts/core'
import type { NetworkSignal } from '@dovetail-ts/core'
import type { DovetailConfig, DovetailService } from '@dovetail-ts/ember'
import type { ClientTransport } from '@dovetail-ts/protocol'

/** The messages arrive after the render, so each `should` check reads again until it passes. */
export function setupRetries(hooks: NestedHooks): void {
  hooks.beforeEach(() => configure({ retryAssertions: true }))
  hooks.afterEach(() => configure({ retryAssertions: false }))
}

let databases = 0

/** Configures the `dovetail` service of the test on an in-page server. */
export async function configureDovetail(
  owner: Owner,
  server: { connect(): ClientTransport; network: NetworkSignal },
  config: Partial<DovetailConfig> = {},
): Promise<DovetailService> {
  const dovetail = owner.lookup('service:dovetail') as DovetailService
  await dovetail.configure({
    transport: () => server.connect(),
    user: { id: 'u1', name: 'Ana', color: '#1d4ed8' },
    sink: { apply: () => {} },
    // Each test has its own database, so the queue of one test does not go to the next one.
    dbName: `test-${++databases}-${Date.now()}`,
    connection: { network: server.network },
    // One "tab" in the page: no Web Lock and no BroadcastChannel to other tests.
    sync: { locks: LOCAL_LOCKS, channel: undefined },
    ...config,
  })
  return dovetail
}
```

- Turn on `retryAssertions`, because server messages arrive after the render.
- Give each test its own `dbName`.
- Give `sync: { locks: LOCAL_LOCKS, channel: undefined }`, so tests do not share a lock or a
  channel.
- Give a real store sink (`storeSink(store)`) when the test reads records.

## Samples

Offline, with a queued write:

```gts
import { render } from '@ember/test-helpers'
import { ember } from '@harnessed-ts/ember'
import { ConnectionBadge, SyncStatus } from '@dovetail-ts/ember'
import { inPageServer } from '@dovetail-ts/server/browser'
import { ConnectionBadgeHarness, SyncStatusHarness } from '@dovetail-ts/test-support'

const page = inPageServer()
const dovetail = await configureDovetail(this.owner, page)
await render(
  <template>
    <ConnectionBadge />
    <SyncStatus />
  </template>,
)
const badge = new ConnectionBadgeHarness(ember())
const status = new SyncStatusHarness(ember())
await badge.state.should.equal('online')

page.network.set('offline')
await dovetail.write('note:1', {
  op: 'upsert',
  document: { data: { type: 'note', id: '1', attributes: { title: 'Plan' } } },
})
await badge.text.should.equal('Offline · 1 queued')
page.network.set('online')
await status.state.should.equal('saved')
```

A refused write goes to the dead letters:

```gts
const page = inPageServer({
  handleWrite: () => ({
    ok: false,
    status: 422,
    errors: [{ title: 'Invalid', detail: 'The title is empty' }],
  }),
})
const dovetail = await configureDovetail(this.owner, page)
await render(<template><DeadLetters /></template>)
const letters = new DeadLettersHarness(ember())
await dovetail.write('note:1', {
  op: 'upsert',
  document: { data: { type: 'note', id: '1', attributes: { title: '' } } },
})
await letters.reasons.should.deep.equal(['The title is empty'])
await letters.discard(0)
await letters.state.should.equal('empty')
```

A second user is plain core code on the same in-page server, with a `FakeClock`:

```ts
import { Connection, PresenceRoom } from '@dovetail-ts/core'
import { FakeClock } from '@dovetail-ts/test-support'

const clock = new FakeClock()
const connection = new Connection({ transport: page.connect, network: page.network })
connection.connect()
const ben = new PresenceRoom({
  connection,
  room: 'board:1',
  user: { id: 'u2', name: 'Ben', color: '#b91c1c' },
  clock,
  typingTimeout: 1500,
})
await avatars.names.should.deep.equal(['Ana', 'Ben'])
ben.typing()
await typing.text.should.equal('Ben is typing')
clock.tick(1500)
await typing.state.should.equal('idle')
```

For the inbox, give `NotificationInbox` a `fetch` that returns an empty page (the in-page server
has no HTTP routes). Wait for the join of `user:u1` (`dovetail.connection?.onJoin`) before you
call `page.server.notify`.

For two editors, give the second `<Dovetail::Editor>` a `LiveDoc` on its own connection
(`@doc` and `@user`). The text of an editor also has the caret labels, so use
`content.should.contain(...)`, not `equal`.

## The harnesses

Make a harness with the driver of the test: `new ConnectionBadgeHarness(ember())`.

| Harness                  | Component                                | `state`                                           | More                                                                                                                                                                                                                        |
| ------------------------ | ---------------------------------------- | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DovetailHarness`        | Any element                              | `data-state` of the host                          | `text`. `DovetailHarness.at(env, selector)`.                                                                                                                                                                                |
| `ConnectionBadgeHarness` | `<Dovetail::ConnectionBadge>`            | `online`, `connecting`, `reconnecting`, `offline` | `text`, `queued`                                                                                                                                                                                                            |
| `SyncStatusHarness`      | `<Dovetail::SyncStatus>`                 | `saved`, `syncing`, `offline`                     | `text`                                                                                                                                                                                                                      |
| `AvatarStackHarness`     | `<Dovetail::AvatarStack>`                | `empty`, `present`                                | `names`, `statuses`, `labels`, `overflow`, `hoverAvatar(i)`, `focusAvatar(i)`, `tooltip`                                                                                                                                    |
| `TypingHarness`          | `<Dovetail::Typing>`                     | `idle`, `typing`                                  | `text`                                                                                                                                                                                                                      |
| `LiveCursorsHarness`     | `<Dovetail::LiveCursors>`                |                                                   | `pointIn`, `cursorNames`, `position(name)`                                                                                                                                                                                  |
| `DeadLettersHarness`     | `<Dovetail::DeadLetters>`                | `empty`, `failed`                                 | `titles`, `reasons`, `retry(i)`, `discard(i)`                                                                                                                                                                               |
| `AuditTrailHarness`      | `<Dovetail::AuditTrail>`                 | `empty`, `loading`, `ready`                       | `titles`, `states`, `event(i)` (an `AuditEventHarness`: `title`, `time`, `at`, `summary`, `changes`), `emptyText`, `hasMore`, `loadOlder`                                                                                   |
| `RecordLockHarness`      | `<Dovetail::RecordLock>`                 | `free`, `mine`, `theirs`                          | `message`, `lost`, `error`, `isPending`, `action`, `edit`, `done`, `takeOver`                                                                                                                                               |
| `CommentsHarness`        | `<Dovetail::Comments>`                   | `empty`, `ready`                                  | `bodies`, `threadStates`, `error`, `write`, `thread(i)` (a `CommentThreadHarness`: `bodies`, `authors`, `reply`, `toggleResolved`, `comment(i)`)                                                                            |
| `CommentHarness`         | one comment                              | `ok`, `edited`, `deleted`                         | `author`, `body`, `at`, `isMine`, `mentionsMe`, `actions`, `edit`, `remove`                                                                                                                                                 |
| `AiResponseHarness`      | `<Dovetail::AiResponse>`                 | `streaming`, `done`, `failed`, `cancelled`        | `content`, `isStreaming`, `isBusy`, `note`, `error`, `announcement`, `label`, `canStop`, `stop`                                                                                                                             |
| `WebhookLogHarness`      | `<Dovetail::WebhookLog>`                 | `empty`, `ready`                                  | `names`, `states`, `delivery(i)`, `emptyText`, `announcement`                                                                                                                                                               |
| `WebhookDeliveryHarness` | one delivery of the webhook log          | `pending`, `retrying`, `delivered`, `failed`      | `name`, `direction`, `peer`, `stateLabel`, `url`, `attempts`, `status`, `nextAttempt`, `error`, `canRetry`, `retry`                                                                                                         |
| `TileGridHarness`        | `<Dovetail::TileGrid>`                   | `empty`, `ready`                                  | `labels`, `values`, `statuses`, `tile(i)`, `name`, `emptyText`                                                                                                                                                              |
| `TileHarness`            | `<Dovetail::Tile>`                       | `ok`, `warn`, `critical`, `none`                  | `label`, `value`, `unit`, `statusLabel`, `delta`, `deltaLabel`, `direction`, `hasChart`, `description`, `more`, `announcement`                                                                                              |
| `SupportChatHarness`     | `<Dovetail::SupportChat>`                | `empty`, `open`, `closed`                         | `role`, `title`, `assignee`, `messages`, `roles`, `message(i)`, `write(text)`, `close`, `reopen`, `assign`, `unassign`, `canWrite`, `canClose`, `canReopen`, `canAssign`, `canUnassign`, `fieldLabel`, `emptyText`, `error` |
| `SupportMessageHarness`  | A message of `<Dovetail::SupportChat>`   | `customer`, `agent`, `system`                     | `author`, `body`, `at`, `isMine`                                                                                                                                                                                            |
| `SupportInboxHarness`    | `<Dovetail::SupportInbox>`               | `empty`, `ready`                                  | `names`, `excerpts`, `states`, `summary(i)`, `selected`, `select(i)`, `chat`, `chooseText`, `emptyText`                                                                                                                     |
| `FieldPresenceHarness`   | `<Dovetail::FieldPresence>`              | `empty`, `present`                                | `field`, `names`, `label`                                                                                                                                                                                                   |
| `PresenceFieldHarness`   | an element with `presenceField`          | none                                              | `field`, `focus`, `blur`                                                                                                                                                                                                    |
| `JobListHarness`         | `<Dovetail::JobList>`                    | `empty`, `ready`                                  | `names`, `states`, `job(i)`, `emptyText`, `canDismissFinished`, `dismissFinished`                                                                                                                                           |
| `JobProgressHarness`     | `<Dovetail::JobProgress>`                | the state of the job                              | `name`, `stateLabel`, `message`, `units`, `percent`, `error`, `log`, `more`, `announcement`, `canCancel`, `cancel`                                                                                                          |
| `EditorHarness`          | `<Dovetail::Editor>`                     | `loading`, `syncing`, `synced`                    | `type(text)`, `content`, `carets`                                                                                                                                                                                           |
| `TiptapEditorHarness`    | A Tiptap editor of `@dovetail-ts/tiptap` |                                                   | `carets`, `caretStyle`, `selections`, `comments`. `TiptapEditorHarness.at(env, selector)`.                                                                                                                                  |
| `HeadingAnchorHarness`   | The link of a guide heading to itself    |                                                   | `href`. Its host is a link named `Link to “…”`.                                                                                                                                                                             |
| `InboxButtonHarness`     | `<Dovetail::InboxButton>`                | `unread`, `empty`                                 | `unread`, `label`, `click`                                                                                                                                                                                                  |
| `InboxHarness`           | `<Dovetail::Inbox>`                      | `loading`, `error`, `empty`, `ready`              | `notifications`, `states`, `selectedTab`, `showUnread`, `showAll`, `markRead(i)`, `archive(i)`, `markAllRead`, `loadMore`, `retry`, `notification(i)`                                                                       |
| `NotificationRowHarness` | One row of the inbox                     | `unread`, `read`                                  | `text`, `markRead`, `archive`, `canMarkRead`                                                                                                                                                                                |
| `ActivityFeedHarness`    | `<Dovetail::ActivityFeed>`               | `empty`, `loading`, `ready`                       | `groups`, `hasMore`, `loadOlder`                                                                                                                                                                                            |
| `ToastBridgeHarness`     | The Joinery `<Toaster>`                  |                                                   | `toasts`, `types`                                                                                                                                                                                                           |
| `InspectorHarness`       | `<DovetailInspector>`                    | the connection state, or `none`                   | `history`, `rooms`, `holders`, `queued`, `deadLetters`, `errors`, `peers`, `docs`                                                                                                                                           |
| `DemoPaneHarness`        | A pane of the Dovetail demo              |                                                   | The tests of the marketing demo use it. An app does not need it.                                                                                                                                                            |
| `StringsHarness`         | Any element, with `.at(env, selector)`   |                                                   | `untranslated(...data)`: the built-in strings outside `⟦…⟧` of the msgid `pseudo()` translator                                                                                                                              |
| `RecordedHarness`        | A value that is not on the page          |                                                   | `value`. `RecordedHarness.of(env, read)` gives it.                                                                                                                                                                          |

A value that is not on the page has no harness of its own: the warnings of a server, the ops in
a sink, or the document of a second user. Read it with `RecordedHarness`. Its `value()` calls
`read`, and with `retryAssertions` on, the check calls `read` again on each try:

```ts
import { RecordedHarness } from '@dovetail-ts/test-support'

const sink = RecordedHarness.of(ember(), () => ops.length)
await sink.value().should.equal(1)
```
