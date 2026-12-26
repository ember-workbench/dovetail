# @dovetail-ts/notifications

The notification stream, the inbox model, activity feeds and the toast bridge to the Joinery
Toaster. An Ember v2 addon.

Part of [Dovetail](https://ember-workbench.dev/dovetail/).

One stream feeds three surfaces (ADR 0009, ADR 0016). The server sends each notification on the
store feed of the per-user room (`user:<id>`). The inbox model keeps them, and the components
show them. Mark as read and archive are optimistic writes, so they work offline.

## Configure the inbox

Make the inbox first, and give its sink to the `SyncClient`. Then connect the inbox.

```ts
import { Connection, SyncClient, WriteQueue, openDovetailDB } from '@dovetail-ts/core'
import { storeSink } from '@dovetail-ts/warp-drive'
import { NotificationInbox } from '@dovetail-ts/notifications'

const inbox = new NotificationInbox({
  userId: user.id,
  url: 'https://sync.example.com', // the HTTP routes of the server
  getToken: () => session.token,
})
const client = new SyncClient({
  connection: new Connection({ transport, getToken: () => session.token }),
  sink: inbox.sink(storeSink(store)), // the notifications, and all ops to the store
  queue: new WriteQueue(await openDovetailDB()),
})
await client.start()
client.connection.connect()
const stop = inbox.connect(client) // joins user:<id> and loads the first page
```

`NotificationInbox` options:

| Option     | Default            |                                                                |
| ---------- | ------------------ | -------------------------------------------------------------- |
| `userId`   | (required)         | The user. The inbox subscribes to `user:<userId>`.             |
| `fetch`    | the global `fetch` | Sends `GET /notifications` and `POST /notifications/read-all`. |
| `url`      | `''`               | The base URL of the HTTP routes.                               |
| `getToken` | (see below)        | The token. The inbox sends `Authorization: Bearer <token>`.    |
| `pageSize` | 20                 | The size of a page.                                            |
| `now`      | `Date.now`         | The clock of the read and archive times.                       |
| `describe` | see below          | The text of a notification.                                    |

`getToken` is necessary when the server has an `authenticate` hook. Such a server refuses an HTTP
request with no Bearer token with 401, unless the host sets `allowAnonymous` on the server. The
inbox calls `getToken` before each request (each page, the unread count and mark all as read),
so it always sends the newest token.

The sink gets the ops of all the rooms of the sync client. Only the feed of the per-user room and
the HTTP pages can add or delete a notification. A notification resource from another room can
change only the read, seen and archived times of a notification that the inbox has, and it makes
no toast.

The default text is `<actor id> <verb> on <target type> <target id>`. Give `describe` to show
names.

| Member                        |                                                                                                                                                               |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `items`                       | The notifications that are not archived, the newest first.                                                                                                    |
| `unreadItems`                 | The loaded unread items.                                                                                                                                      |
| `unread`                      | The unread count of the server, with the local changes. The same in all tabs.                                                                                 |
| `state`, `error`              | `idle`, `loading` or `error`, and the message of the last error.                                                                                              |
| `loaded`, `hasMore`           | True after the first page, and while older pages exist.                                                                                                       |
| `sink(inner?)`                | The `StoreSink` for the `SyncClient`.                                                                                                                         |
| `connect(client)`             | Subscribes and loads the first page. Returns a function that stops it.                                                                                        |
| `load()`, `loadMore()`        | Loads the first page again, or the next older page.                                                                                                           |
| `retry()`                     | Sends the request that failed last again.                                                                                                                     |
| `markRead(id)`, `archive(id)` | Optimistic writes through the `SyncClient`. They queue offline. Each write has only the time that changes (`readAt` or `archivedAt`).                         |
| `markAllRead()`               | `POST /notifications/read-all`. It rolls back when the request fails. Offline, it queues a mark read for each loaded item, and sends the request when online. |
| `onNotification(listener)`    | Calls `listener` for each new notification of the live feed.                                                                                                  |
| `describe(item)`              | The text of an item.                                                                                                                                          |

## The components

Each component takes the inbox as an argument. Import them in a `.gts` file, or use
`<Dovetail::Name>` in a classic template.

```gts
import { Toaster } from '@ember-joinery/ember'
import { ActivityFeed, Inbox, InboxButton, ToastBridge } from '@dovetail-ts/notifications'

<template>
  <InboxButton @inbox={{inbox}} {{on 'click' this.open}} />
  <Inbox @inbox={{inbox}} />
  <Toaster />
  <ToastBridge @inbox={{inbox}} @client={{client}} @mute={{array 'assigned'}} />
</template>
```

| Component                  | Arguments                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------- |
| `<Dovetail::InboxButton>`  | `@inbox`. A Joinery `Button` with the unread count. `data-state`: `unread` or `empty`.      |
| `<Dovetail::Inbox>`        | `@inbox`, `@tab` (`unread` or `all`). `data-state`: `loading`, `error`, `empty` or `ready`. |
| `<Dovetail::ActivityFeed>` | `@events`, `@scope`, `@window`, `@actorName`, `@describe`, `@hasMore`, `@onLoadOlder`.      |
| `<Dovetail::ToastBridge>`  | `@inbox`, `@client`, `@types`, `@mute`. It renders nothing.                                 |

The inbox has the Unread and All tabs (the arrow keys move between them), "Mark as read",
"Archive", "Mark all as read", "Load more", an empty state and an error state with "Retry". Each
button has an accessible name with the text of its notification. A status region tells a
screen reader the unread count.

## Toasts

The toast bridge shows each new notification and these sync events in the Joinery `Toaster`:
`offline`, `online` (back online), `dead-letter` (a write that the server refused, also from
another tab) and `rollback` (a refused write of this tab that rolled back). One write gives one
toast. `@types` is the list of the notification verbs that make a toast (the default is all
verbs). `@mute` takes verbs and sync events. Dovetail has no toast component of its own.
Without Ember, call `bridgeToasts({ toasts, inbox, client, types, mute })`.

## Activity feeds

`<Dovetail::ActivityFeed>` groups the events of one actor and one verb in a short time
("Ana edited 3 notes"). It takes any list of `ActivityEvent` (`verb`, `actor`, `createdAt`,
`target`):

- `notificationActivity(inbox.items)` gives the events of the notifications.
- `ActivityLog` keeps live events. Give `log.add` as the `onActivity` of the Tiptap extension of
  `@dovetail-ts/tiptap`.

`@scope` (a record, a room, a document or a team, as `{ type, id }`) keeps the events of that
target. `@onLoadOlder` runs when "Load older" becomes visible, and when the user presses it.
`groupActivity(events, { window, scope })` and `describeGroup(group, actorName)` do the same
work without a component.

## Translate the strings

Each string that the components show is in `messages` (also at `@dovetail-ts/notifications/messages`), in the
[msgid](https://github.com/joegaudet/msgid) shape. Register a msgid translator as
`translator:main` to show the strings in the language of the app. Without a translator, the
components show English. An argument such as `@label` has priority over the translator.

```ts
owner.register('translator:main', translator, { instantiate: false })
```

## Tests

The harnesses are in `@dovetail-ts/test-support`: `InboxButtonHarness`, `InboxHarness` (and
`NotificationRowHarness`), `ActivityFeedHarness` and `ToastBridgeHarness`.

```ts
const inbox = new InboxHarness(ember())
await inbox.selectedTab.should.equal('Unread 2')
await inbox.markRead(0)
await inbox.notifications.should.deep.equal(['Ana commented on note-1'])
```
