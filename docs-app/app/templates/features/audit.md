# Audit trail

An audit trail tells who did what to a record, and when: "Ana updated note 1", with the value of
each changed field before and after. The server records each event, and the members of a room
see it at once.

An event is an `audit-event` resource in the [store feed](store-feed.md). Thus it needs no new
message, and it works on each transport and on each server. The server side is a trail. The
client side is `dovetail.audit()` and one component.

See it in the [stories](https://ember-workbench.dev/dovetail/stories/): `Dovetail/AuditTrail/Live` runs a real server in the page.

## The event resource

```json
{
  "type": "audit-event",
  "id": "0b8f6c1e",
  "attributes": {
    "action": "updated",
    "at": "2026-12-11T09:02:00.000Z",
    "changes": { "title": ["Plan", "Plan B"], "apiToken": ["[redacted]", "[redacted]"] },
    "summary": null,
    "metadata": {},
    "seq": 2,
    "previousHash": "807ebcaf…",
    "hash": "5d0c41a9…",
    "traceparent": null
  },
  "relationships": {
    "actor": { "data": { "type": "user", "id": "u1" } },
    "target": { "data": { "type": "note", "id": "1" } }
  }
}
```

- `action` is a word of your app, as `created`, `updated`, `deleted` or `approved`.
- `changes` has the value of each changed field before and after. It is `null` for an action
  that changes no field.
- `actor` is who did it. It is `null` for the system.
- `seq`, `previousHash` and `hash` make the [hash chain](#the-hash-chain).
- `traceparent` is the W3C trace context of the code that did the action (see
  [OpenTelemetry](#opentelemetry-and-benchdog)).

An event goes to the audit room of its record, `audit:<type>:<id>`, or to the rooms that you
give. Your `authorize` hook decides who joins an audit room. Each member of the room reads each
attribute.

## Secret fields

The value of a secret field does not go into an event. The event tells that the field changed,
and it has `[redacted]` in place of the two values. By default a field is secret when its name
has `password`, `secret`, `token` or `key`. The `redact` option takes the names of your secret
fields, or a function.

## Rails

Make the tables, then add one line to a model:

```bash
bin/rails generate dovetail:audit
bin/rails db:migrate
```

```ruby
class Note < ApplicationRecord
  audits_dovetail
end
```

Each create, update and destroy of a note makes an event after the commit. An update that
changes no audited attribute makes no event.

The actor is `Dovetail::Rails::Current.actor`. Set it for each request:

```ruby
class ApplicationController < ActionController::Base
  before_action { Dovetail::Rails::Current.actor = current_user }
end
```

- `audits_dovetail` takes `only` and `except` (the attributes whose changes go into the events),
  `rooms` (a room, a list, or a proc that gets the record), `actor` (a method name, a proc or a
  record), `type` (default: the model name) and `metadata` (a hash, or a proc that gets the
  record).
- `Dovetail::Rails.with_actor(user) { ... }` sets the actor for a block, as in a job.
- `config.audit_redact` sets the secret fields. `config.audit_store` sets another store.

For an action that is not a change of a model, use the trail:

```ruby
Dovetail::Rails.audit.record(action: "approved", target: invoice, actor: current_user,
                             summary: "Above the limit, with a second signature")
```

## Django

Add the middleware after the authentication middleware, run `migrate`, then add one line to a
model:

```python
MIDDLEWARE = [
    # ...
    "django.contrib.auth.middleware.AuthenticationMiddleware",
    "dovetail_django.audit.ActorMiddleware",
]
```

```python
from django.db import models
from dovetail_django import audit


@audit.audits()
class Note(models.Model):
    title = models.CharField(max_length=200)
```

Each create, update and delete of a note makes an event after the commit. The actor is the user
of the request.

- `audits` takes `only` and `exclude` (the fields whose changes go into the events), `rooms` (a
  room, a list, or a function that gets the record), `actor`, `type` (default: the class name)
  and `metadata`.
- `with audit.acting(user):` sets the actor for a block, as in a Celery task.
- `DOVETAIL["AUDIT"]` has the options `STORE`, `REDACT` and `SNAPSHOT`.

For an action that is not a change of a model, use `record` (or `arecord` in async code):

```python
audit.record("approved", target=invoice, actor=request.user,
             summary="Above the limit, with a second signature")
```

## Node

```ts
import { auditTrail } from '@dovetail-ts/server'

const audit = auditTrail(server, { store })

await audit.record({
  action: 'updated',
  actor: { type: 'user', id: user.id },
  target: { type: 'note', id: note.id },
  changes: { title: ['Plan', 'Plan B'] },
})
```

`store` is an `AuditStore`: four methods (`last`, `append`, `list` and `chain`) on your
database. The default is `MemoryAuditStore`, which is for tests and demos, because it loses the
events when the process stops. When two processes write to one chain at the same time, the
store throws `AuditConflict` for the second one, and the trail tries again.

## Ember

```gts
import Component from '@glimmer/component'
import { service } from '@ember/service'
import { AuditTrail } from '@dovetail-ts/ember'
import type { DovetailService } from '@dovetail-ts/ember'

export default class NoteHistory extends Component<{ Args: { noteId: string } }> {
  @service declare dovetail: DovetailService

  audit = this.dovetail.audit(this, `audit:note:${this.args.noteId}`)

  <template><AuditTrail @events={{this.audit.events}} @broken={{this.audit.broken}} /></template>
}
```

A member that joins the room gets the newest 50 events (the `snapshot` option), then each new
event. The component takes:

- `@actorName`, `@targetName` and `@fieldLabel`: functions that give the names of your app. The
  defaults are the ids and the names of the fields.
- `@formatTime`: the text of a time. The default is the date and time in the locale of the
  browser.
- `@hasMore` and `@onLoadOlder`: a "Load older" button. Get an older page from a route of your
  server (`audit.list(room, { before, limit })`), and give it to `this.audit.add(events)`.

This sample is a test of this guide. It runs a real server in the page:

```gts
const page = inPageServer()
const trail = auditTrail(page.server)
const dovetail = await configureDovetail(this.owner, page)
const live = dovetail.audit(this.owner, 'audit:note:1')
await render(<template><AuditTrail @events={{live.events}} @broken={{live.broken}} /></template>)
const view = new AuditTrailHarness(ember())
await view.state.should.equal('empty')

const note = { type: 'note', id: '1' }
await trail.record({
  action: 'created',
  actor: { type: 'user', id: 'ana' },
  target: note,
  changes: { title: [null, 'Plan'] },
})
await view.titles.should.deep.equal(['ana created note 1'])

await trail.record({
  action: 'updated',
  actor: { type: 'user', id: 'ben' },
  target: note,
  changes: { title: ['Plan', 'Plan B'], password: ['old', 'new'] },
})
await view.titles.should.deep.equal(['ben updated note 1', 'ana created note 1'])
await view
  .event(0)
  .changes.should.deep.equal(['title: Plan → Plan B', 'password: [redacted] → [redacted]'])

await live.check()
await view.states.should.deep.equal(['ok', 'ok'])
```

## The hash chain

The events of one record are a chain. Each event has a number (`seq`, from 1), the hash of the
event before it (`previousHash`) and its own hash: SHA-256 of the event, with `previousHash` in
it. Thus a changed event, a removed event and a moved event show.

- On the server, `verify` reads the chain of a record from the store and tells the first event
  that is wrong: `audit.verify(target)` in Node, `Dovetail::Rails.audit.verify(target)` in
  Rails and `await audit.averify(target)` in Django.
- In the browser, `live.check()` checks the events that the page has, and
  `<Dovetail::AuditTrail @broken>` marks the wrong ones.
- The three servers make the same hash for the same event. The tests of each server have the
  same example.

The chain shows a change to the stored events. It does not stop a person who can write to the
database and who makes each hash again. For that risk, copy the hash of the newest event to a
place that this person cannot write, at an interval.

## OpenTelemetry and Benchdog

The trail uses only the OpenTelemetry API, and only when your app has it. An event keeps the
`traceparent` of the code that did the action, so you can go from an event to its trace.

- Node: give the API to the trail, `auditTrail(server, { otel })`, with
  `import * as otel from '@opentelemetry/api'`.
- Rails and Django: no code. The trail finds the API when the app has it.

Benchdog Observe reads OpenTelemetry, so it shows these traces with no more code. The trail has
no dependency on Benchdog.

## Tests

`AuditTrailHarness` of `@dovetail-ts/test-support` reads the component: `titles()`, `states()`,
`event(i)`, `emptyText()`, `hasMore()` and `loadOlder()`. An event has `title()`, `time()`,
`at()`, `summary()` and `changes()`. Read [Harnesses](../testing/harnesses.md).
