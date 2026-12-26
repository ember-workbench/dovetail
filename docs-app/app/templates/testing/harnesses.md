# Harnesses

Each Dovetail component has a harness in `@dovetail-ts/test-support`. A harness reads the
component the way a user sees it, so a test does not depend on the markup. Each component test,
guide sample and demo test uses a harness and the `@harnessed-ts/should` matchers:

```ts
await badge.state.should.equal('offline')
```

A test does not use `assert`, `expect` or raw DOM queries. The samples in the sections from
"Set up the tests" to "Test the inbox" are the code of the guide tests (`docs-app/tests/examples`),
so they run in each build.

## The harness list

Each harness extends `DovetailHarness`, a `ComponentHarness` of `@harnessed-ts/core`. Make a
harness with the driver of your test: `new ConnectionBadgeHarness(ember())` in an Ember test.

| Harness                  | Component                              | `state()`                                         | More                                                                                                                                                                                                                                                                                                        |
| ------------------------ | -------------------------------------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DovetailHarness`        | Any element                            | `data-state` of the host                          | `text()`. `DovetailHarness.at(env, selector)` reads any element.                                                                                                                                                                                                                                            |
| `ConnectionBadgeHarness` | `<Dovetail::ConnectionBadge>`          | `online`, `connecting`, `reconnecting`, `offline` | `text()`, `queued()`.                                                                                                                                                                                                                                                                                       |
| `SyncStatusHarness`      | `<Dovetail::SyncStatus>`               | `saved`, `syncing`, `offline`                     | `text()`.                                                                                                                                                                                                                                                                                                   |
| `AvatarStackHarness`     | `<Dovetail::AvatarStack>`              | `empty`, `present`                                | `names()`, `statuses()`, `labels()`, `overflow()`, `hoverAvatar(i)`, `focusAvatar(i)`, `tooltip()`.                                                                                                                                                                                                         |
| `TypingHarness`          | `<Dovetail::Typing>`                   | `idle`, `typing`                                  | `text()`.                                                                                                                                                                                                                                                                                                   |
| `LiveCursorsHarness`     | `<Dovetail::LiveCursors>`              |                                                   | `pointIn()`, `cursorNames()`, `position(name)`.                                                                                                                                                                                                                                                             |
| `DeadLettersHarness`     | `<Dovetail::DeadLetters>`              | `empty`, `failed`                                 | `titles()`, `reasons()`, `retry(i)`, `discard(i)`.                                                                                                                                                                                                                                                          |
| `AuditTrailHarness`      | `<Dovetail::AuditTrail>`               | `empty`, `loading`, `ready`                       | `titles()`, `states()`, `event(i)` (`title()`, `time()`, `at()`, `summary()`, `changes()`), `emptyText()`, `hasMore()`, `loadOlder()`. Read [Audit trail](../features/audit.md).                                                                                                                            |
| `RecordLockHarness`      | `<Dovetail::RecordLock>`               | `free`, `mine`, `theirs`                          | `message()`, `lost()`, `error()`, `isPending()`, `action()`, `edit()`, `done()`, `takeOver()`. Read [Record locks](../features/locks.md).                                                                                                                                                                   |
| `FieldPresenceHarness`   | `<Dovetail::FieldPresence>`            | `empty`, `present`                                | `field()`, `names()`, `label()`                                                                                                                                                                                                                                                                             |
| `PresenceFieldHarness`   | an element with `presenceField`        | none                                              | `field()`, `focus()`, `blur()`                                                                                                                                                                                                                                                                              |
| `CommentsHarness`        | `<Dovetail::Comments>`                 | `empty`, `ready`                                  | `bodies()`, `threadStates()`, `error()`, `write(text)`, `thread(i)` (`bodies()`, `authors()`, `reply(text)`, `toggleResolved()`, `comment(i)`). Read [Comments](../features/comments.md).                                                                                                                   |
| `CommentThreadHarness`   | one thread of the comments             | `open`, `resolved`                                | `bodies()`, `authors()`, `reply(text)`, `toggleResolved()`, `comment(i)`                                                                                                                                                                                                                                    |
| `CommentHarness`         | one comment                            | `ok`, `edited`, `deleted`                         | `author()`, `body()`, `at()`, `isMine()`, `mentionsMe()`, `actions()`, `edit(text)`, `remove()`                                                                                                                                                                                                             |
| `AiResponseHarness`      | `<Dovetail::AiResponse>`               | `streaming`, `done`, `failed`, `cancelled`        | `content()`, `isStreaming()`, `isBusy()`, `note()`, `error()`, `announcement()`, `label()`, `canStop()`, `stop()`. Read [Streamed AI responses](../features/ai.md).                                                                                                                                         |
| `WebhookLogHarness`      | `<Dovetail::WebhookLog>`               | `empty`, `ready`                                  | `names()`, `states()`, `delivery(i)`, `emptyText()`, `announcement()`. Read [Webhook inbox and outbox](../features/webhooks.md).                                                                                                                                                                            |
| `WebhookDeliveryHarness` | one delivery of the webhook log        | `pending`, `retrying`, `delivered`, `failed`      | `name()`, `direction()`, `directionLabel()`, `peer()`, `stateLabel()`, `url()`, `attempts()`, `status()`, `nextAttempt()`, `error()`, `more()`, `canRetry()`, `retryLabel()`, `retry()`.                                                                                                                    |
| `TileGridHarness`        | `<Dovetail::TileGrid>`                 | `empty`, `ready`                                  | `labels()`, `values()`, `statuses()`, `tile(i)`, `name()`, `emptyText()`. Read [Live dashboard tiles](../features/tiles.md).                                                                                                                                                                                |
| `TileHarness`            | `<Dovetail::Tile>`                     | `ok`, `warn`, `critical`, `none`                  | `label()`, `value()`, `unit()`, `statusLabel()`, `delta()`, `deltaLabel()`, `direction()`, `hasChart()`, `description()`, `more()`, `announcement()`.                                                                                                                                                       |
| `SupportChatHarness`     | `<Dovetail::SupportChat>`              | `empty`, `open`, `closed`                         | `role()`, `title()`, `assignee()`, `messages()`, `roles()`, `message(i)`, `write(text)`, `close()`, `reopen()`, `assign()`, `unassign()`, `canWrite()`, `canClose()`, `canReopen()`, `canAssign()`, `canUnassign()`, `fieldLabel()`, `emptyText()`, `error()`. Read [Support chat](../features/support.md). |
| `SupportMessageHarness`  | A message of `<Dovetail::SupportChat>` | `customer`, `agent`, `system`                     | `author()`, `body()`, `at()`, `isMine()`.                                                                                                                                                                                                                                                                   |
| `SupportInboxHarness`    | `<Dovetail::SupportInbox>`             | `empty`, `ready`                                  | `names()`, `excerpts()`, `states()`, `summary(i)`, `selected()`, `select(i)`, `chat`, `chooseText()`, `emptyText()`.                                                                                                                                                                                        |
| `JobListHarness`         | `<Dovetail::JobList>`                  | `empty`, `ready`                                  | `names()`, `states()`, `job(i)`, `emptyText()`, `canDismissFinished()`, `dismissFinished()`. Read [Live job status](../features/jobs.md).                                                                                                                                                                   |
| `JobProgressHarness`     | `<Dovetail::JobProgress>`              | the state of the job                              | `name()`, `stateLabel()`, `message()`, `units()`, `percent()`, `error()`, `log()`, `more()`, `announcement()`, `canCancel()`, `cancel()`.                                                                                                                                                                   |
| `EditorHarness`          | `<Dovetail::Editor>`                   | `loading`, `syncing`, `synced`                    | `type(text)`, `content()`, `carets()`, `marked(id)`.                                                                                                                                                                                                                                                        |
| `InboxButtonHarness`     | `<Dovetail::InboxButton>`              | `unread`, `empty`                                 | `unread()`, `label()`, `click()`.                                                                                                                                                                                                                                                                           |
| `InboxHarness`           | `<Dovetail::Inbox>`                    | `loading`, `error`, `empty`, `ready`              | `notifications()`, `states()`, `selectedTab()`, `showUnread()`, `showAll()`, `markRead(i)`, `archive(i)`, `markAllRead()`, `loadMore()`, `retry()`, `emptyText()`, `errorText()`.                                                                                                                           |
| `NotificationRowHarness` | One row of the inbox                   | `unread`, `read`                                  | `text()`, `markRead()`, `archive()`, `canMarkRead()`. `inbox.notification(i)` gives it.                                                                                                                                                                                                                     |
| `ActivityFeedHarness`    | `<Dovetail::ActivityFeed>`             | `empty`, `loading`, `ready`                       | `groups()`, `hasMore()`, `loadOlder()`.                                                                                                                                                                                                                                                                     |
| `ToastBridgeHarness`     | The Joinery `<Toaster>`                |                                                   | `toasts()`, `types()`. It reads the toasts of `<Dovetail::ToastBridge>` by their roles.                                                                                                                                                                                                                     |
| `InspectorHarness`       | `<DovetailInspector>`                  | the connection state, or `none`                   | `history()`, `rooms()`, `holders()`, `queued()`, `deadLetters()`, `errors()`, `peers()`, `docs()`. Read [Inspector](inspector.md).                                                                                                                                                                          |

`harness.<method>.should` calls the method when the check runs. Await each check.

## Set up the tests

The samples use two small helpers. `setupRetries` turns on `retryAssertions` of Harnessed:
the messages of the server arrive after the render, so each check reads again until it passes or
the time ends. `configureDovetail` configures the `dovetail` service of the test on an in-page
server, with its own IndexedDB database.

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

/** An in-page server: `inPageServer()`, or a `FakeHub` with its `NetworkSwitch`. */
interface TestServer {
  connect(): ClientTransport
  network: NetworkSignal
}

let databases = 0

/** Configures the `dovetail` service of the test on an in-page server. `config` adds options. */
export async function configureDovetail(
  owner: Owner,
  server: TestServer,
  config: Partial<DovetailConfig> = {},
): Promise<DovetailService> {
  const dovetail = owner.lookup('service:dovetail') as DovetailService
  await dovetail.configure({
    transport: () => server.connect(),
    user: { id: 'u1', name: 'Ana', color: '#1d4ed8' },
    sink: { apply: () => {} },
    // Each test has its own database, so the queue of one test does not go to the next one.
    dbName: `guide-test-${++databases}-${Date.now()}`,
    connection: { network: server.network },
    // One "tab" in the page: no Web Lock and no BroadcastChannel to other tests.
    sync: { locks: LOCAL_LOCKS, channel: undefined },
    ...config,
  })
  return dovetail
}
```

Each sample below is the body of a rendering test:

```ts
module('Example | status components', function (hooks) {
  setupRenderingTest(hooks)
  setupRetries(hooks)

  test('the badge and the sync status show offline, and the queued write', async function () {
    // the sample
  })
})
```

## Test the connection badge offline

`page.network.set('offline')` closes the transports of the in-page server, and the client sees
that the device is offline. A write then waits in the queue.

```gts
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
await status.text.should.equal('Offline: 1 change waits')

page.network.set('online')
await badge.state.should.equal('online')
await status.state.should.equal('saved')
```

## Test a server that is down

With `FakeHub`, the device and the server have separate network states. The client below has
`ALWAYS_ONLINE` as its network, so a hub that is offline looks like a server that is down.

```gts
const network = new NetworkSwitch()
const hub = new FakeHub({ network })
const server = createDovetailServer()
hub.onConnection(peer => server.accept(peer))
// The device stays online, and the hub drops each connection: the server is down.
await configureDovetail(this.owner, { connect: () => hub.connect(), network: ALWAYS_ONLINE })
await render(<template><ConnectionBadge /></template>)
const badge = new ConnectionBadgeHarness(ember())
await badge.state.should.equal('online')

network.set('offline')
await badge.state.should.equal('reconnecting')
await badge.text.should.equal('Reconnecting')
```

## Test presence with a second user

A second user is plain core code in the same page: a `Connection` and a `PresenceRoom` on the
same in-page server. Its timers run on a `FakeClock`, so the test does not wait 1.5 seconds for
the typing to stop.

```gts
const page = inPageServer()
await configureDovetail(this.owner, page)
await render(
  <template>
    <Presence @room='board:1' as |presence|>
      <AvatarStack @presence={{presence}} />
      <Typing @presence={{presence}} />
    </Presence>
  </template>,
)
const avatars = new AvatarStackHarness(ember())
const typing = new TypingHarness(ember())
await avatars.names.should.deep.equal(['Ana'])

// Ben is a second client in the same page. His timers run on a fake clock.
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

## Test a refused write

`handleWrite` of the in-page server refuses each write. The write goes to the dead letters, and
the harness reads the title and the reason.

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
await letters.state.should.equal('empty')

await dovetail.write('note:1', {
  op: 'upsert',
  document: { data: { type: 'note', id: '1', attributes: { title: '' } } },
})
await letters.state.should.equal('failed')
await letters.titles.should.deep.equal(['Save note 1'])
await letters.reasons.should.deep.equal(['The title is empty'])

await letters.discard(0)
await letters.state.should.equal('empty')
```

## Test the inbox

The inbox joins the per-user room. `server.notify` sends a live notification, and the inbox and
the inbox button show it. The in-page server has no HTTP routes, so the `fetch` of the inbox gives
an empty first page.

```gts
const page = inPageServer({ authenticate: token => (token === 't1' ? { id: 'u1' } : null) })
const inbox = new NotificationInbox({
  userId: 'u1',
  getToken: () => 't1',
  // The in-page server has no HTTP routes: the first page is empty.
  fetch: () => Promise.resolve(Response.json({ data: [], meta: { next: null, unread: 0 } })),
  describe: item => `${item.actor.id} ${item.verb} on ${item.target.id}`,
})
const dovetail = await configureDovetail(this.owner, page, {
  getToken: () => 't1',
  sink: inbox.sink(),
})
const stop = dovetail.sync ? inbox.connect(dovetail.sync) : () => {}
await render(
  <template>
    <InboxButton @inbox={{inbox}} />
    <Inbox @inbox={{inbox}} />
  </template>,
)
const button = new InboxButtonHarness(ember())
const panel = new InboxHarness(ember())
await panel.state.should.equal('empty')
// The server sends a notification only to the members of the per-user room.
await new Promise<void>(joined => dovetail.connection?.onJoin('user:u1', joined))

await page.server.notify('u1', {
  verb: 'commented',
  actor: { type: 'user', id: 'ben' },
  target: { type: 'note', id: 'note-1' },
})
await button.unread.should.equal('1')
await panel.notifications.should.deep.equal(['ben commented on note-1'])

await panel.markRead(0)
await button.unread.should.equal('0')
```

## Test an editor

`EditorHarness` reads the state, the text and the carets of `<Dovetail::Editor>`. For a second
user, give a second editor a `LiveDoc` on its own connection (`@doc` and `@user`). The render
tests of `@dovetail-ts/ember` do this. The guide tests do not run an editor sample, so the lines
below come from those render tests:

- `await anas.type('Hello from Ana')` replaces the content, as a user who types it.
- `await bens.content.should.contain('Hello from Ana')` reads the text of the other editor. The
  text also has the name labels of the remote carets, so use `contain`, not `equal`.
- `await bens.carets.should.deep.equal(['Ana'])` reads the names of the remote carets.
- `await anas.state.should.equal('synced')` waits until the server has each local change.
