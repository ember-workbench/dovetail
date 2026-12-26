# Comments

Comments let the users of your app talk about a record: an invoice, a task, a document. Each
record of each type can have comments, with no change to its table.

- A comment is plain text. A user can change and delete the comments that the user wrote.
- A reply goes into the thread of a first comment. A thread has one level.
- A user can resolve a thread, and open it again.
- A comment can mention users. Each mentioned user gets a [notification](notifications.md). The
  author of a thread gets a notification for each reply.

A comment is a `comment` resource in the [store feed](store-feed.md). Thus the members of the
comment room see each comment at once, on each transport and on each server. A client writes
with an HTTP request.

See them in the [stories](https://ember-workbench.dev/dovetail/stories/): `Dovetail/Comments/Live` runs a real server in the page, with two users.

## The comment resource

```json
{
  "type": "comment",
  "id": "8d1f0c0e-6d5e-4a53-9a55-6c2f3f1f6a10",
  "attributes": {
    "body": "Is the date final? @Ben",
    "createdAt": "2026-12-11T09:00:00.000Z",
    "editedAt": null,
    "deletedAt": null,
    "resolvedAt": null,
    "authorName": "Ana",
    "mentions": ["u2"],
    "traceparent": null
  },
  "relationships": {
    "author": { "data": { "type": "user", "id": "u1" } },
    "target": { "data": { "type": "note", "id": "1" } },
    "parent": { "data": null }
  }
}
```

- The room of the comments of a record is `comments:<type>:<id>`. A member that joins the room
  gets each comment of the record.
- `parent` is the first comment of the thread, for a reply. A reply to a reply goes to the same
  first comment.
- A deleted comment stays, with an empty `body` and a `deletedAt`, so its replies keep their
  place.
- Only the first comment of a thread has a `resolvedAt`.
- The body has 10000 characters at most, and a comment mentions 20 users at most.

Show the body as text, and never as HTML. `<Dovetail::Comments>` does that.

## The HTTP endpoint

`POST <path>/comments`, with `Authorization: Bearer <token>` and a JSON body:

```json
{
  "action": "create",
  "target": { "type": "note", "id": "1" },
  "body": "Yes.",
  "parentId": "8d1f0c0e-6d5e-4a53-9a55-6c2f3f1f6a10",
  "mentions": ["u1"]
}
```

| Action    | Fields                                    | Who can do it               |
| --------- | ----------------------------------------- | --------------------------- |
| `create`  | `target`, `body`, `parentId`, `mentions`. | A user that can write.      |
| `edit`    | `id`, `body`.                             | The author, or a moderator. |
| `delete`  | `id`.                                     | The author, or a moderator. |
| `resolve` | `id` of a first comment.                  | A user that can write.      |
| `reopen`  | `id` of a first comment.                  | A user that can write.      |

The answer is 200 with the comment in `data`.

- 401: the token is not valid. 403: the user cannot write to the comment room (your `authorize`
  hook gets the room `comments:<type>:<id>` and the action `write`), or the user is not the
  author.
- 404: there is no such comment. 422: the body is empty or too long, the parent is not a comment
  of the record, or the comment is deleted.
- 400: the request is not valid. A type cannot have a colon. 413: the request is too large.

Your `authorize` hook decides who reads the comments of a record (the `join` of the room) and
who writes them. A moderator is a user for which your `canModerate` rule gives true.

## Rails

Make the table:

```bash
bin/rails generate dovetail:comments
bin/rails db:migrate
```

`mount Dovetail::Rails.app => "/dovetail"` serves `POST /dovetail/comments`. There is no more
setup. The comments are in the `dovetail_comments` table, so each process has the same comments.

Write a comment from your code:

```ruby
Dovetail::Rails.comments.create(target: invoice, author: current_user, body: "Paid on Monday.")
```

- `Dovetail::Rails.comments` is the board: `create(target:, author:, body:, parent_id:,
mentions:)`, `edit(id, user, body)`, `remove(id, user)`, `resolve(id)`, `reopen(id)` and
  `list(record)`. A record is a model, or a hash with `type` and `id`.
- `config.comment_moderate = ->(user, comment) { user.admin? }` lets a user change and delete
  the comments of other users.
- `config.comment_notify = false` sends no notification.
- `config.comment_store` sets another store.

## Django

Add the table with `python manage.py migrate`. The ASGI app of `dovetail_django.asgi` serves
`POST /dovetail/comments`. There is no more setup. The comments are in the `dovetail_comments`
table.

Write a comment from your code:

```python
from dovetail_django import comments

comments.create(invoice, request.user, "Paid on Monday.")
```

- `comments.create(record, author, body, parent_id=None, mentions=())`,
  `comments.edit(id, user, body)`, `comments.remove(id, user)`, `comments.resolve(id)`,
  `comments.reopen(id)` and `comments.list(record)` are for sync code. Each has a twin for async
  code with the prefix `a`, as `comments.acreate`.
- `DOVETAIL["COMMENTS"]` has the options `MODERATE` (a function, or its dotted path:
  `(user, comment)` gives true for a moderator), `AUTHOR_NAME`, `NOTIFY` and `STORE`.

## Node

```ts
import { recordComments } from '@dovetail-ts/server'

const comments = recordComments(server, { store, canModerate: user => user.admin })
app.post('/dovetail/comments', c => comments.fetch(c.req.raw)) // Hono
```

`comments.fetch` takes a `Request` and gives a `Response`, so it works in each framework with
the Fetch API. The default store is `MemoryCommentStore`, for one process and for tests. Give a
`CommentStore` on your database: three methods (`get`, `save` and `list`).

## Ember

Tell the service where the endpoint is, in the same place where you configure the connection:

```ts
await this.dovetail.configure({
  transport,
  user,
  getToken,
  comments: { url: '/dovetail/comments' },
})
```

```gts
import Component from '@glimmer/component'
import { service } from '@ember/service'
import { Comments } from '@dovetail-ts/ember'
import type { DovetailService } from '@dovetail-ts/ember'

export default class NoteComments extends Component<{ Args: { noteId: string } }> {
  @service declare dovetail: DovetailService

  comments = this.dovetail.comments(this, { type: 'note', id: this.args.noteId })

  <template><Comments @comments={{this.comments}} @people={{@people}} /></template>
}
```

`<Dovetail::Comments>` shows the threads, with a field to write a comment and the buttons
"Reply", "Edit", "Delete", "Resolve" and "Open again".

- `@people` is a list of `{ id, name }`. A body with `@Ana` then mentions Ana.
  `mentionsIn(body, people)` gives the same ids as data.
- `@canModerate={{true}}` shows "Delete" on the comments of other users. The server decides.
- `@formatTime` changes the text of a time.

`LiveComments` has the tracked `comments` (the oldest first), `threads`, `count`, `pending` and
`error`, and the calls `add(body, { parentId, mentions })`, `edit(id, body)`, `remove(id)`,
`resolve(id)` and `reopen(id)`.

This sample is a test of this guide. It runs a real server in the page:

```gts
const page = inPageServer({
  authenticate: token => (token ? { id: token, name: 'Ana' } : null),
  authorize: () => true,
})
const board = recordComments(page.server)
const dovetail = await configureDovetail(this.owner, page, {
  getToken: () => 'u1',
  comments: {
    url: '/dovetail/comments',
    // The requests go to the comment endpoint of the server in the page.
    fetch: (url, init) => board.fetch(new Request(new URL(url, location.href), init)),
  },
})
const note = { type: 'note', id: '1' }
const live = dovetail.comments(this.owner, note)
await render(<template><Comments @comments={{live}} /></template>)
const comments = new CommentsHarness(ember())
await comments.state.should.equal('empty')

const ben = { id: 'u2', name: 'Ben' }
const first = await board.create({ target: note, author: ben, body: 'Is this final?' })
await comments.bodies.should.eql(['Is this final?'])

await comments.thread(0).reply('Yes, it is.')
await comments.thread(0).authors.should.eql(['Ben', 'Ana'])

await board.resolve(first.id, ben)
await comments.thread(0).state.should.equal('resolved')
```

## Notifications

A comment makes notifications with the [notification](notifications.md) feature, so they show
in `<Dovetail::Inbox>` with no more code:

| Verb        | Who gets it                                                            |
| ----------- | ---------------------------------------------------------------------- |
| `mentioned` | Each user in `mentions`, but not the author.                           |
| `replied`   | The author of the first comment of the thread, when not mentioned too. |

The `target` of the notification is the record. Its attributes have `commentId`, `actorName` and
`body` (the first 280 characters of the comment).

## OpenTelemetry and Benchdog

The board uses only the OpenTelemetry API, and only when your app has it. Each action (`create`,
`edit`, `delete`, `resolve`, `reopen`) is a span with the id of the comment and its record. A
span never has the body of a comment. A comment keeps the `traceparent` of the request that
wrote it.

- Node: give the API to the module, `recordComments(server, { otel })`, with
  `import * as otel from '@opentelemetry/api'`.
- Rails and Django: no code. The board finds the API when the app has it.

Benchdog Observe reads OpenTelemetry, so it shows these spans with no more code. The module has
no dependency on Benchdog.

## Tests

`CommentsHarness` of `@dovetail-ts/test-support` reads the comments: `bodies()`,
`threadStates()`, `error()`, `write(text)` and `thread(i)`. A `CommentThreadHarness` has
`bodies()`, `authors()`, `reply(text)`, `toggleResolved()` and `comment(i)`. A `CommentHarness`
has `author()`, `body()`, `at()`, `isMine()`, `mentionsMe()`, `actions()`, `edit(text)` and
`remove()`. Read [Harnesses](../testing/harnesses.md).
