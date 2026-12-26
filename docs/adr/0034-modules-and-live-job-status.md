# 0034: Modules, snapshot providers and live job status

Status: accepted (2026-12-11)

## Context

Dovetail has the parts of a real-time app: rooms, the store feed, documents, presence and
notifications. An app still writes the same features on them again and again: the status of a
long job, an audit trail, record locks, comments, a chat.

The maintainer decided on 2026-12-11:

- Dovetail gets modules: features that an app adds with code that is written before. A Rails
  app includes a concern, and the feature works.
- Each module works on each server (Node, Rails, Django) and on each transport.
- Each module has demos.
- Each module is built for OpenTelemetry and works with Benchdog.
- The modules that are about real-time state live in Dovetail. The modules that are about a
  workflow with a link, a PIN or a sign-off live in Mortise.

The first module is live job status.

## Decision

**A module is a resource in the store feed.** A module does not add a message to the wire
protocol, and the version stays 1. The server publishes JSON:API documents to rooms
(`publish`), and the client reads the feed of those rooms. Thus each transport and each hosted
adapter carries a module with no change.

**A module has the same parts on each server.** The contract (the resource type and its
attributes) is in `@dovetail-ts/protocol`. The Node server, the Ruby gem and the Python package
each have the same server code with the same names. The Rails gem and the Django package add the
one-line form for the framework: a concern, a decorator.

**The client part is in `@dovetail-ts/ember`.** A module adds a plain model with tracked state,
components, harnesses in `@dovetail-ts/test-support`, stories and a guide page. It adds no
package, so the shared build files do not change.

**Snapshot providers.** The store feed sends changes, not the first state. A module often has a
small state that a page must show at once, as the jobs that run. `server.snapshot(provider)`
adds a provider: `(room, user)` gives the documents of the room now. The server sends them in a
`feed` after the `ack` of a join with no `since`, or of a join that gets `reset`. The cursor of
that feed is the cursor of the `ack`. A client needs no change. A provider runs after
`authorize`, and its error goes to `onError` and does not fail the join. `docs/protocol.md` has
this as an addition to version 1.

**Live job status.** A `job` resource has `name`, `state` (`queued`, `running`, `succeeded`,
`failed`, `cancelled`), `progress`, `done`, `total`, `message`, `log`, the three times, `error`,
`result` and `traceparent`. A tracker (`trackJobs`, `Dovetail::Jobs::Tracker`,
`dovetail_sync.jobs.Tracker`) makes and changes jobs:

- A change of the state goes out at once. Progress and log lines go out at most one time in
  each interval (100 ms). The Node tracker sends the last one with a timer. The Ruby and Python
  trackers have no timer: the next change carries the newest state, and the end of a job always
  goes out.
- A job store keeps the jobs for the snapshot provider: a job in work with no limit, a finished
  job for 5 minutes. The Rails gem and the Django package have a store on the cache, so a worker
  process and a web process see the same jobs.
- A failed job has the message of the error only. A stack trace can show paths and data.
- `Dovetail::Rails::TracksJob` tracks an ActiveJob job. `dovetail_django.jobs.tracked` tracks a
  function, so it has no dependency on Celery.
- In Ember: `LiveJobs` (`dovetail.jobs(owner, rooms)`), `<Dovetail::JobList>` and
  `<Dovetail::JobProgress>`.

**OpenTelemetry and Benchdog.** A module uses only the OpenTelemetry API, and only when the app
has it: an `otel` option in Node, the `OpenTelemetry` module in Ruby, the `opentelemetry` package
in Python. A record that starts work in another process carries `traceparent`, and the work runs
in a span of that trace. A span has ids, names and states. It has no user text and no secret.
Benchdog Observe reads OpenTelemetry, so it shows these spans with no code of its own. A module
has no dependency on Benchdog.

**The relay mode of Django (2026-12-26).** With `DOVETAIL["RELAY"]` set (ADR 0032), each Django
module sends `publish`, `remove` and `notify` through the relay:

- The modules get a server from `state.module_server()`. In the relay mode it is a
  `relay.ModuleServer`, so no module has code for the relay.
- A module keeps its data in its store before it sends. A send that the relay does not take goes
  to the log, and the work of the module goes on, as for the model decorators. A direct call of
  `publish` raises `RelayError`, as before.
- The hook route `authorize` asks the room guards before the `AUTHORIZE` hook, because the relay
  has no guard. Thus the rooms of the support agents stay private. `IS_AGENT` gets the user as
  the dict of the token.

## Consequences

- A relay has no snapshot providers, so a member that joins through it gets only the changes
  after the join. The HTTP endpoints of the modules are in the ASGI app, and a relay does not
  serve them. The two are later work.
- The jobs of a room are open to each member of the room. The guide tells the developer to use
  the per-user room for the work of one user, and to keep secrets out of a job.
- The cache stores write the list of the jobs of a room in two steps. Two jobs that start in one
  room at the same instant can lose one of them from the list for late members, until its next
  change.
- A worker process in Rails or Django reaches the web processes only through the fan-out that
  the app set up (the ActionCable adapter, the channel layer).
- The Rails gem has a new development dependency, `activejob`, for the specs of `TracksJob`.
- The destructive badge of Joinery has too little contrast at 12 px for the axe audit, so a
  failed job has an outline badge and a red error text.
