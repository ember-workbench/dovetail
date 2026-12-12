# Notifications

One notification stream feeds three surfaces: toasts, an inbox and activity feeds. A notification
is a JSON:API resource of the type `notification`. The server sends it on the store feed of the
per-user room `user:<id>`, as any other record. Email is not in scope.

## The notification resource

| Field                       | Value                                     |
| --------------------------- | ----------------------------------------- |
| `attributes.verb`           | A non-empty string, as `commented`.       |
| `attributes.createdAt`      | An ISO 8601 date-time.                    |
| `attributes.readAt`         | An ISO 8601 date-time, or null.           |
| `attributes.seenAt`         | An ISO 8601 date-time, or null.           |
| `attributes.archivedAt`     | An ISO 8601 date-time, or null. Optional. |
| `relationships.actor.data`  | The resource identifier of the actor.     |
| `relationships.target.data` | The resource identifier of the target.    |

`parseMessage` checks these fields on each `notification` resource. `userRoom(id)` of
`@dovetail-ts/protocol` gives the name of the room.

## Send a notification

On the Node server:

```ts
await server.notify('u2', {
  verb: 'commented',
  actor: { type: 'user', id: 'u1' },
  target: { type: 'note', id: '1' },
})
```

`notify` makes the resource, stores it in the notification store, and publishes it to the
per-user room. The Rails gem has `Dovetail::Rails.notify` and the `notifies_dovetail` model macro.
The Django app has `dovetail_django.notify` and the `@notifies` model decorator. Read
[Node server](../servers/node-server.md), [Rails](../servers/rails.md) and
[Django](../servers/django.md).

## The inbox model

Make the inbox first, and give its sink to the sync client. Then connect the inbox.

```ts
import { Connection, SyncClient, WriteQueue, openDovetailDB } from '@dovetail-ts/core'
import { storeSink } from '@dovetail-ts/warp-drive'
import { NotificationInbox } from '@dovetail-ts/notifications'

const inbox = new NotificationInbox({
  userId: user.id,
  url: 'https://sync.example.com', // the base of the HTTP routes of the server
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

With the Ember service, give `inbox.sink(storeSink(store))` as the `sink` of `configure()`, and
call `inbox.connect(dovetail.sync)` after it.

| Option     | Default            | What it does                                                   |
| ---------- | ------------------ | -------------------------------------------------------------- |
| `userId`   | (required)         | The user. The inbox subscribes to `user:<userId>`.             |
| `fetch`    | the global `fetch` | Sends `GET /notifications` and `POST /notifications/read-all`. |
| `url`      | `''`               | The base URL of the HTTP routes.                               |
| `getToken` | (see below)        | The token. The inbox sends `Authorization: Bearer <token>`.    |
| `pageSize` | 20                 | The size of a page.                                            |
| `now`      | `Date.now`         | The clock of the read and archive times.                       |
| `describe` | see below          | The text of a notification.                                    |

`getToken` is necessary when the server has an `authenticate` hook. Such a server refuses an HTTP
request with no Bearer token with 401: read [Auth hooks](auth-hooks.md). The inbox calls
`getToken` before each request.

The default text is `<actor id> <verb> on <target type> <target id>`. Give `describe` to show
names.

| Member                        | What it does                                                                  |
| ----------------------------- | ----------------------------------------------------------------------------- |
| `items`                       | The notifications that are not archived, the newest first.                    |
| `unreadItems`                 | The loaded unread items.                                                      |
| `unread`                      | The unread count of the server, with the local changes. The same in all tabs. |
| `state`, `error`              | `idle`, `loading` or `error`, and the message of the last error.              |
| `loaded`, `hasMore`           | True after the first page, and while older pages exist.                       |
| `sink(inner?)`                | The `StoreSink` for the sync client.                                          |
| `connect(client)`             | Subscribes and loads the first page. Returns a function that stops it.        |
| `load()`, `loadMore()`        | Loads the first page again, or the next older page.                           |
| `retry()`                     | Sends the request that failed last again.                                     |
| `markRead(id)`, `archive(id)` | Optimistic writes through the sync client. They queue offline. See below.     |
| `markAllRead()`               | `POST /notifications/read-all`. It rolls back when the request fails.         |
| `onNotification(listener)`    | Calls `listener` for each new notification of the live feed.                  |
| `describe(item)`              | The text of an item.                                                          |

- The inbox must be on the sink, because the server does not send the feed of a write back to its
  sender.
- The sink gets the ops of all the rooms of the sync client. Only the feed of the per-user room
  and the HTTP pages can add or delete a notification. A notification resource from another room
  can change only the read, seen and archived times of a notification that the inbox has. It makes
  no toast.
- `markRead(id)` and `archive(id)` send a partial notification with only the time that changes:
  `{ type, id, attributes: { readAt } }` or `{ type, id, attributes: { archivedAt } }`. The server
  sets a time only when it is null, so a queued mark read cannot undo a newer archive. The ledger
  merges the time into the local record.
- Offline, `markAllRead()` queues a mark read for each loaded unread item, and sends the request
  when the connection opens again. After a reload, only the queued mark reads stay.
- The unread count is the loaded unread items, plus the unread items on the server that are not
  loaded (`meta.unread` of the last page).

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
button has an accessible name with the text of its notification.

## Toasts

The toast bridge shows each new notification and these sync events in the Joinery `Toaster`:

- `offline` and `online` (back online).
- `dead-letter`: a write that the server refused, also from another tab.
- `rollback`: a refused write of this tab that rolled back.

One write gives one toast. `@types` is the list of the notification verbs that make a toast (the
default is all verbs). `@mute` takes verbs and sync events. Without Ember, call
`bridgeToasts({ toasts, inbox, client, types, mute })`.

## Activity feeds

`<Dovetail::ActivityFeed>` groups the events of one actor and one verb that are 5 minutes apart or
less ("Ana edited 3 notes"). It takes any list of `ActivityEvent` (`verb`, `actor`, `createdAt`,
`target`):

- `notificationActivity(inbox.items)` gives the events of the notifications.
- `ActivityLog` keeps live events. Give `log.add` as the `onActivity` of `createDovetail`.

`@scope` (a record, a room, a document or a team, as `{ type, id }`) keeps the events of that
target, and the events with no target. `@onLoadOlder` runs when "Load older" becomes visible, and
when the user presses it. `groupActivity(events, { window, scope })` and
`describeGroup(group, actorName)` do the same work without a component.

## The HTTP routes

The protocol has no message for a page of older notifications or for "mark all as read". The
servers have two HTTP routes for them:

- `GET /notifications`: a page. Query: `filter` (`unread`, `all`, `archived`), `before` (the
  `meta.next` of the page before) and `limit`. The answer has `data` and
  `meta: { next, unread }`.
- `POST /notifications/read-all`: the answer is `{ meta: { updated } }`.

Both take the user of the `Authorization: Bearer <token>` header.
