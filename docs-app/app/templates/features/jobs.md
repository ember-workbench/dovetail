# Live job status

Some work takes a long time: an export, an import, a virus scan, a report. Live job status shows
that work to the user while the server does it: the state, a progress bar, the step in work, a
log, and the result or the error.

A job is a `job` resource in the [store feed](store-feed.md). Thus it needs no new message, and
it works on each transport and on each server. The server side is a tracker. The client side is
`dovetail.jobs()` and two components.

See it in the [stories](https://ember-workbench.dev/dovetail/stories/): `Dovetail/JobList/Live` runs a real server in the page.

## The job resource

```json
{
  "type": "job",
  "id": "6f1c0a52",
  "attributes": {
    "name": "export",
    "state": "running",
    "progress": 0.25,
    "done": 5,
    "total": 20,
    "message": "Row 5",
    "log": ["Opened orders.csv"],
    "queuedAt": "2026-12-11T09:00:00.000Z",
    "startedAt": "2026-12-11T09:00:02.000Z",
    "finishedAt": null,
    "error": null,
    "result": null,
    "traceparent": null
  }
}
```

- `state` is `queued`, `running`, `succeeded`, `failed` or `cancelled`.
- `progress` is the part that is done, from 0 to 1. It is `null` when the job cannot tell.
- `done` and `total` are units, as rows. They are `null` when the job does not count.
- `error` is the message of the error of a failed job. The tracker does not send a stack trace.
- `result` is JSON from the work, as the URL of an export.
- `traceparent` is the W3C trace context of the code that made the job (see
  [OpenTelemetry](#opentelemetry-and-benchdog)).

Each member of the room reads each attribute. Do not put a secret in the name, the message, the
log or the result.

## The rooms of a job

A job goes to the rooms that you give. Use the per-user room (`user:<id>`) for the work of one
user. Only that user can join it. Use a room of your app (as `team:7`) for work that a team sees,
and let the `authorize` hook decide who joins it. With no room, the job goes to its own room,
`job:<id>`.

## Rails

Include `Dovetail::Rails::TracksJob` in an ActiveJob job. The members of the rooms see the job
from the queue to its end, with no more code:

```ruby
class ExportJob < ApplicationJob
  include Dovetail::Rails::TracksJob

  tracks_dovetail rooms: ->(job) { "user:#{job.arguments.first}" }

  def perform(user_id)
    rows = Order.where(user_id: user_id)
    rows.each_with_index do |row, index|
      write(row)
      dovetail_job.progress(index + 1, rows.size)
    end
    { "url" => export_url } # the result of the job
  end
end
```

- `perform_later` publishes the job as `queued`. The worker publishes `running`, then
  `succeeded` with the value of `perform`, or `failed` with the message of the error. It raises
  the error again, so the retry rules of your queue stay the same.
- The id of the job is the `job_id` of ActiveJob.
- `tracks_dovetail` takes `rooms` (a room, a list, or a proc that gets the job), `name` (default:
  `export` for `ExportJob`), `attributes` (more attributes of the resource) and `result: false`
  (keeps the value of `perform` off the job).
- `dovetail_job` has `progress(done, total, message)`, `progress(part)`, `log(line)` and
  `running(message)`.

For work that is not an ActiveJob job, use the tracker:

```ruby
Dovetail::Rails.jobs.run(name: "export", rooms: "user:#{user.id}") do |job|
  job.progress(0.5, nil, "Half done")
  { "url" => export_url }
end
```

The jobs are in `Rails.cache`, so a worker process and a web process see the same jobs. Use a
cache that the processes share (Redis, Memcached, Solid Cache). `config.job_store` sets another
store.

## Django

`dovetail_django.jobs.tracked` makes each call of a function a job. It works on a Celery task, an
RQ job, a management command or a plain function:

```python
from celery import shared_task
from dovetail_django import jobs


@shared_task
@jobs.tracked(rooms=lambda user_id: f"user:{user_id}")
def export(user_id):
    rows = list(Order.objects.filter(user_id=user_id))
    for index, row in enumerate(rows):
        write(row)
        jobs.current().progress(index + 1, len(rows))
    return {"url": export_url}  # the result of the job
```

- The job is `running` when the function starts, then `succeeded` with its value, or `failed`
  with the message of the error. The error goes on to the caller.
- `tracked` takes `rooms`, `id` and `attributes` (values, or functions that get the arguments of
  the call), `name` (default: the name of the function) and `result=False`.
- To show the job while it waits in the queue, make it before you send the task, and give its id
  to the task:

```python
job = jobs.start("export", rooms=f"user:{user.pk}")
export.delay(user.pk, job.id)


@shared_task
@jobs.tracked(id=lambda user_id, job_id: job_id)
def export(user_id, job_id): ...
```

- `jobs.start`, `jobs.run` and `jobs.attach` are for sync code. `jobs.astart`, `jobs.arun` and
  `jobs.aattach` are for async code. A coroutine function with `tracked` gets an async job:
  `await jobs.current().progress(1, 2)`.
- The jobs are in the Django cache (`DOVETAIL["CACHE"]`). A worker process sends to the web
  processes through the channel layer, so set `DOVETAIL["CHANNEL_LAYER"]` (see
  [Django](../servers/django.md)).
- `DOVETAIL["JOBS"]` has the options of the tracker: `STORE`, `KEEP`, `THROTTLE` and `LOG_LINES`.

Without Django, use `dovetail_sync.jobs.Tracker(server)`. It has the same methods, each one a
coroutine.

## Node

```ts
import { trackJobs } from '@dovetail-ts/server'
import { userRoom } from '@dovetail-ts/protocol'

const jobs = trackJobs(server)

await jobs.run({ name: 'export', rooms: userRoom(user.id) }, async job => {
  for (const [index, row] of rows.entries()) {
    await write(row)
    job.progress(index + 1, rows.length)
  }
  return { url: exportUrl }
})
```

- `jobs.run(init, work)` makes the job, runs the work, and ends the job with the result or the
  error of the work. It throws the error again.
- `jobs.start(init)` gives a handle for work that another part of your code does:
  `progress`, `log`, `running`, `succeed`, `fail` and `cancel`.
- `jobs.attach(id)` gives the handle of a job that another process made. For that, give each
  tracker a `store` that the processes share. A store has `save`, `load` and `list`.
- The options: `logLines` (50), `throttleMs` (100), `keepMs` (5 minutes), `store`, `otel`.

## What each tracker does

- A change of the state goes out at once. Progress and log lines go out at most one time in
  each interval (100 ms), so a fast loop does not fill the feed. The last state always goes out
  with the end of the job.
- A finished job stays for 5 minutes for a member that joins later. A job in work stays until it
  ends.
- A member that joins a room gets the jobs of that room at once, after the `ack` of the join.
  Thus a user who loads the page again sees the job that runs. The trackers use a
  [snapshot provider](store-feed.md#snapshot-providers) for this.
- After a finished state, a job does not change.

## Show the jobs in Ember

`dovetail.jobs(owner, rooms)` gives the jobs of one or more rooms, live, until `owner` is
destroyed:

```gts
import Component from '@glimmer/component'
import { service } from '@ember/service'
import { JobList } from '@dovetail-ts/ember'
import type { DovetailService } from '@dovetail-ts/ember'
import { userRoom } from '@dovetail-ts/protocol'
import type { JobResource } from '@dovetail-ts/protocol'

const url = (job: JobResource) => (job.attributes.result as { url: string } | null)?.url

export default class Exports extends Component {
  @service('dovetail') declare dovetail: DovetailService

  jobs = this.dovetail.jobs(this, userRoom(this.dovetail.user.id))

  <template>
    <JobList @jobs={{this.jobs.jobs}} @onDismissFinished={{this.jobs.dismissFinished}} as |job|>
      {{#if (url job)}}
        <a href={{url job}}>Download</a>
      {{/if}}
    </JobList>
  </template>
}
```

`LiveJobs` has:

| Member               | What it gives                                                             |
| -------------------- | ------------------------------------------------------------------------- |
| `jobs`               | The jobs of the rooms, the newest first. Tracked.                         |
| `active`, `finished` | The jobs in work, and the jobs that ended.                                |
| `get(id)`            | One job.                                                                  |
| `onChange(listener)` | Calls the listener with a job and the job as it was before.               |
| `onFinish(listener)` | Calls the listener when a job that was in work here ends, as for a toast. |
| `dismiss(id)`        | Takes a job off this list. The server keeps it.                           |
| `dismissFinished()`  | Takes each finished job off this list.                                    |

The jobs do not go into the WarpDrive store. But when the sync client subscribes to the same
room (`dovetail.subscribe`), the store sink gets the `job` records too. Use a room that the sync
client does not subscribe to, or give the store a schema for `job`.

## The components

`<Dovetail::JobList>` shows a list of jobs, or an empty state. `<Dovetail::JobProgress>` shows
one job.

| Argument             | On            | What it does                                                                           |
| -------------------- | ------------- | -------------------------------------------------------------------------------------- |
| `@jobs`              | `JobList`     | The jobs.                                                                              |
| `@job`               | `JobProgress` | The job.                                                                               |
| `@describe`          | Both          | Gives the name of a job for a person. Default: "Nightly report" from `nightly_report`. |
| `@log`               | Both          | Shows the last log lines: `true` for 5 lines, or a number.                             |
| `@onCancel`          | Both          | Adds a Cancel button to a job in work. It calls the function with the job.             |
| `@onDismissFinished` | `JobList`     | Adds a "Clear finished" button.                                                        |

- The block gets the job. Use it for a link to the result.
- `@onCancel` does not change the job. Ask your server to stop the work, and call `cancel` on the
  handle there.
- A hidden live region says each change of the state ("Export: Done"), but not each step of the
  progress.
- Each string goes through the translator of the app (`translator:main`). The ids start with
  `dovetail.job.` and `dovetail.job-list.`.

## Test with the harnesses

`JobListHarness` and `JobProgressHarness` of `@dovetail-ts/test-support` read the components. This
test runs a real server in the page (see [Harnesses](../testing/harnesses.md) for
`configureDovetail`):

```ts
const page = inPageServer()
const jobs = trackJobs(page.server)
const dovetail = await configureDovetail(this.owner, page)
const live = dovetail.jobs(this.owner, 'exports')
await render(<template><JobList @jobs={{live.jobs}} /></template>)
const list = new JobListHarness(ember())
await list.state.should.equal('empty')

const job = jobs.start({ name: 'export', rooms: 'exports', total: 20 })
await list.states.should.deep.equal(['queued'])
job.progress(5, 20, 'Row 5')
await list.job(0).percent.should.equal('25%')
await list.job(0).message.should.equal('Row 5')

job.succeed({ url: '/exports/1.csv' })
await list.job(0).stateLabel.should.equal('Done')
await list.job(0).announcement.should.equal('Export: Done')
```

## OpenTelemetry and Benchdog

Each tracker uses only the OpenTelemetry API, and only when your app has it. With no
OpenTelemetry, a tracker does the same work with no traces.

- When code makes a job, the tracker puts the active trace context in `traceparent`.
- `run` (and `TracksJob`, and `tracked`) runs the work in a span with the name `job <name>`, in
  that trace. Thus the trace of the request that asked for the export has the span of the worker
  that did it, across processes.
- The span has the attributes `dovetail.job.id`, `dovetail.job.name` and `dovetail.job.state`. An
  error of the work is on the span. The span has no message, no log line and no result.

In Node, give the API to the tracker. In Rails and Django, the tracker finds it:

```ts
import * as otel from '@opentelemetry/api'

const jobs = trackJobs(server, { otel })
```

Benchdog Observe reads OpenTelemetry. When the OpenTelemetry SDK of your app sends to Benchdog,
the job spans show there with the other spans of the trace. A Benchdog flag can turn the feature
on for some users: check the flag in your code before you start the job, and before you render
the list.
