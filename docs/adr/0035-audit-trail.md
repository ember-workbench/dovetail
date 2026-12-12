# 0035: Audit trail

Date: 2026-12-11. State: accepted.

## Context

The maintainer asked for an audit trail as a module (ADR 0034): who did what to a record, and
when, on each server and each transport, with code that an app drops in.

## Decision

- An event is an `audit-event` resource in the store feed. `@dovetail-ts/protocol` has the
  contract: `AuditResource`, `auditRoom` (`audit:<type>:<id>`) and `auditCanonical`.
- The events of one record are a hash chain: `seq` from 1, `previousHash`, and `hash`, which is
  SHA-256 of the canonical text of the event. The canonical text is JSON with sorted keys and
  no white space, of the id, the action, the time, the actor, the target, the changes, the
  summary, the metadata, `seq` and `previousHash`. It does not have `traceparent`. The three
  servers have one shared example of the hash in their tests.
- A store keeps the events. It refuses a second event with the same `seq` in a chain
  (`AuditConflict`), and the trail tries again, at most five times. Rails has
  `RecordAuditStore` (two tables, from `rails generate dovetail:audit`). Django has
  `ModelAuditStore` (two models, in migration `0002`). Node has the `AuditStore` interface and
  `MemoryAuditStore`.
- The value of a secret field does not go into an event. The default rule is a field name with
  `password`, `secret`, `token` or `key`.
- Rails: `audits_dovetail` in a model, and `Dovetail::Rails::Current.actor`. Django:
  `@audit.audits()` on a model, and `ActorMiddleware`. The events go out after the commit.
- A snapshot provider gives the newest 50 events to a member that joins a room.
- Ember: `dovetail.audit(owner, rooms)` (`LiveAudit`) and `<Dovetail::AuditTrail>`.
  `LiveAudit.check()` checks the hashes in the browser.
- OpenTelemetry: an event keeps the `traceparent` of the code that did the action. The trail
  makes no span of its own.

## Consequences

- The chain shows a change to the stored events. A person who can write to the database can
  make each hash again. The guide says this, and tells how to anchor the newest hash.
- Each member of an audit room reads the events. The `authorize` hook of the app decides who
  joins.
- The Django model signal reads the values of a record at `post_init`, so an update with
  `QuerySet.update()` makes no event. The same is true for `update_all` in Rails.
- The check in the browser covers only the events that the page has.
