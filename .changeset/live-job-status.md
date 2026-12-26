---
'@dovetail-ts/protocol': minor
'@dovetail-ts/server': minor
'@dovetail-ts/ember': minor
'@dovetail-ts/test-support': minor
---

Live job status (ADR 0034): the members of a room see how far a long piece of work is.

- `@dovetail-ts/protocol` has the `job` resource: `JobResource`, `JOB_STATES`, `jobRoom`,
  `isFinished` and `isJob`.
- `@dovetail-ts/server` has `trackJobs(server)`, with `start`, `run` and `attach`, and
  `server.snapshot(provider)`: a provider gives the state of a room to a member that joins.
- `@dovetail-ts/ember` has `dovetail.jobs(owner, rooms)` (`LiveJobs`), `<Dovetail::JobList>` and
  `<Dovetail::JobProgress>`.
- `@dovetail-ts/test-support` has `JobListHarness` and `JobProgressHarness`.

The `dovetail` gem has `Dovetail::Jobs::Tracker` and `server.snapshot`. The `dovetail-rails` gem
has `Dovetail::Rails.jobs` and `Dovetail::Rails::TracksJob` for ActiveJob. `dovetail-sync` has
`dovetail_sync.jobs`, and `dovetail-django` has `dovetail_django.jobs` with `tracked`.
