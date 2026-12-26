# Record locks and field presence

Some records must have one editor at a time: an invoice, a form with many fields, a record with
no merge. A record lock gives the record to one user. Each other user sees who edits it, and
cannot change it until the lock is free.

Field presence is lighter. It does not stop a write. It shows, next to each form field, the
other users whose cursor is in that field.

A lock is a `record-lock` resource in the [store feed](store-feed.md). Thus the members of the
lock room see it on each transport and on each server. A client asks for the lock with an HTTP
request. Field presence uses the [presence](presence.md) of the room, so it needs no server
code.

See them in the [stories](https://ember-workbench.dev/dovetail/stories/): `Dovetail/RecordLock/Live` runs a real server in the page, with two users.

## How a lock works

- A user takes the lock of a free record. The server sends the lock to the lock room,
  `lock:<type>:<id>`.
- The lock lasts 30 seconds (the `ttl` option). The client of the holder renews it each 10
  seconds. Thus a tab that closes, or a device that goes offline, loses the lock in 30 seconds
  at most.
- When the user is done, the client gives the lock back, and the server sends the remove. The
  client also gives the lock back when the component goes away.
- The server refuses a second user with status 409, and tells who has the lock.
- A user can take the lock from its holder only when your `canTakeOver` rule says so. The first
  holder then sees who took it.
- The holder of a lock is a user, not a tab. Two tabs of one user share the lock.

A lock in the browser is a help for the user. It is not a guard. Your server must check the
lock before it writes the record: each server below has a call for that.

## The lock resource

```json
{
  "type": "record-lock",
  "id": "note:1",
  "attributes": {
    "acquiredAt": "2026-12-11T09:00:00.000Z",
    "expiresAt": "2026-12-11T09:00:30.000Z",
    "ttl": 30000,
    "holderName": "Ana",
    "traceparent": null
  },
  "relationships": {
    "holder": { "data": { "type": "user", "id": "u1" } },
    "target": { "data": { "type": "note", "id": "1" } }
  }
}
```

`ttl` is the time in ms from the send to the end of the lock. The client uses it, and not
`expiresAt`, so a wrong clock on the device does not change the end. Each member of the lock
room reads the name of the holder.

## The HTTP endpoint

`POST <path>/locks`, with `Authorization: Bearer <token>` and a JSON body:

```json
{ "action": "acquire", "target": { "type": "note", "id": "1" } }
```

| Action      | Result                                                              |
| ----------- | ------------------------------------------------------------------- |
| `acquire`   | Takes the lock, or renews it. 200 with the lock in `data`.          |
| `release`   | Gives the lock back. 200 with `data: null`.                         |
| `take-over` | Takes the lock from its holder. 403 unless `canTakeOver` allows it. |

- 409: another user has the lock. The lock is in `meta.lock`.
- 401: the token is not valid. 403: the user cannot write to the lock room (your `authorize`
  hook gets the room `lock:<type>:<id>` and the action `write`).
- 400: the body is not valid. A type cannot have a colon.

## Rails

`mount Dovetail::Rails.app => "/dovetail"` serves `POST /dovetail/locks`. There is no more
setup. The locks are in `Rails.cache`, so use a cache that your processes share (Redis,
Memcached, Solid Cache).

Check the lock before a write:

```ruby
class NotesController < ApplicationController
  rescue_from(Dovetail::Rails::Locked) { |error| render json: error.as_json, status: :locked }

  def update
    Dovetail::Rails.lock!(@note, current_user)
    @note.update!(note_params)
  end
end
```

- `Dovetail::Rails.locks` is the keeper: `acquire(record, user)`, `release(record, user)`,
  `take_over(record, user)`, `get(record)` and `held_by?(record, user)`. A record is a model, or
  a hash with `type` and `id`.
- `config.lock_ttl` sets the seconds of a lock (default 30).
- `config.lock_take_over = ->(user, lock) { user.admin? }` lets a user take a lock over.
- `config.lock_store` sets another store.

## Django

The ASGI app of `dovetail_django.asgi` serves `POST /dovetail/locks`. There is no more setup.
The locks are in the Django cache, so use a cache that your processes share (Redis, Memcached,
the database).

Check the lock before a write:

```python
from django.http import JsonResponse
from dovetail_django import locks


def update(request, pk):
    note = Note.objects.get(pk=pk)
    try:
        locks.require(note, request.user)
    except locks.Locked as error:
        return JsonResponse(error.as_json(), status=423)
    ...
```

- `locks.acquire(record, user)`, `locks.release(record, user)`, `locks.take_over(record, user)`,
  `locks.get(record)` and `locks.held_by(record, user)` are for sync code. Each has a twin for
  async code with the prefix `a`, as `locks.arequire`.
- `DOVETAIL["LOCKS"]` has the options `TTL` (seconds), `TAKE_OVER` (a function, or its dotted
  path: `(user, lock)` gives true when the user can take the lock), `HOLDER_NAME` and `STORE`.

## Node

```ts
import { recordLocks } from '@dovetail-ts/server'

const locks = recordLocks(server, { canTakeOver: user => user.admin })
app.post('/dovetail/locks', c => locks.fetch(c.req.raw)) // Hono

// In the route that saves a note:
if (!(await locks.heldBy({ type: 'note', id }, user))) return c.json({ errors: [] }, 423)
```

`locks.fetch` takes a `Request` and gives a `Response`, so it works in each framework with the
Fetch API. The default store is `MemoryLockStore`, for one process. With more than one process,
give a `LockStore` on a database or a cache that the processes share: three methods (`take`,
`get` and `drop`), with an atomic `take`.

## Ember

Tell the service where the endpoint is, in the same place where you configure the connection:

```ts
await this.dovetail.configure({
  transport,
  user,
  getToken,
  recordLocks: { url: '/dovetail/locks' },
})
```

```gts
import Component from '@glimmer/component'
import { service } from '@ember/service'
import { RecordLock } from '@dovetail-ts/ember'
import type { DovetailService } from '@dovetail-ts/ember'

export default class NoteForm extends Component<{ Args: { noteId: string } }> {
  @service declare dovetail: DovetailService

  lock = this.dovetail.recordLock(this, { type: 'note', id: this.args.noteId })

  get closed() {
    return !this.lock.isMine
  }

  <template>
    <RecordLock @lock={{this.lock}} />
    <fieldset disabled={{this.closed}}>
      ...
    </fieldset>
  </template>
}
```

`<Dovetail::RecordLock>` shows who edits the record, with a button: "Edit" for a free record,
"Done" for the holder, and "Take over" with `@canTakeOver={{true}}` when another user has the
lock. `LiveLock` has the tracked `state` (`free`, `mine` or `theirs`), `isMine`, `holderName`,
`lostTo`, `pending` and `error`, and the calls `acquire()`, `release()` and `takeOver()`.

This sample is a test of this guide. It runs a real server in the page:

```gts
const page = inPageServer({
  authenticate: token => (token ? { id: token, name: token } : null),
  authorize: () => true,
})
const locks = recordLocks(page.server)
const dovetail = await configureDovetail(this.owner, page, {
  getToken: () => 'u1',
  recordLocks: {
    url: '/dovetail/locks',
    // The requests go to the lock endpoint of the server in the page.
    fetch: (url, init) => locks.fetch(new Request(new URL(url, location.href), init)),
  },
})
const note = { type: 'note', id: '1' }
const live = dovetail.recordLock(this.owner, note)
await render(<template><RecordLock @lock={{live}} /></template>)
const lock = new RecordLockHarness(ember())
await lock.message.should.equal('No user edits this record.')

await lock.edit()
await lock.state.should.equal('mine')

await locks.takeOver(note, { id: 'u2', name: 'Ben' })
await lock.message.should.equal('Ben edits this record.')
await lock.lost.should.equal('Ben took the lock from you.')
```

## Field presence

Put the `presenceField` modifier on each input, and `<Dovetail::FieldPresence>` next to its
label:

```gts
import { FieldPresence, presenceField } from '@dovetail-ts/ember'

<template>
  <label for='title'>Title</label>
  <FieldPresence @presence={{this.presence}} @field='title' />
  <input id='title' {{presenceField this.presence 'title'}} />
</template>
```

`this.presence` is `this.dovetail.presence(this, room)`. While the focus is in the input, the
modifier sets `field` in the presence of the local user. The component shows the other users
with that field: a dot in the color of each user, and the name. `fieldPeople(state, field)`
gives the same users as data.

## OpenTelemetry and Benchdog

The keeper uses only the OpenTelemetry API, and only when your app has it. Each action
(`acquire`, `release`, `take-over`) is a span with the id of the lock and the outcome
(`acquired`, `renewed`, `locked`, `taken`, `released` or `not-held`). A lock keeps the
`traceparent` of the request that took it.

- Node: give the API to the module, `recordLocks(server, { otel })`, with
  `import * as otel from '@opentelemetry/api'`.
- Rails and Django: no code. The keeper finds the API when the app has it.

Benchdog Observe reads OpenTelemetry, so it shows these spans with no more code. The module has
no dependency on Benchdog.

## Tests

`RecordLockHarness` of `@dovetail-ts/test-support` reads the lock: `message()`, `lost()`,
`error()`, `isPending()`, `action()`, `edit()`, `done()` and `takeOver()`. `FieldPresenceHarness` has `field()`,
`names()` and `label()`. `PresenceFieldHarness` is an input with the modifier: `field()`,
`focus()` and `blur()`. Read [Harnesses](../testing/harnesses.md).
