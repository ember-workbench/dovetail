# 0036: Record locks and field presence

Date: 2026-12-11. State: accepted.

## Context

The maintainer asked for record locks and field presence as a module (ADR 0034): one user edits
a record at a time, on each server and each transport, with code that an app drops in.

## Decision

- A lock is a `record-lock` resource in the store feed, in the room `lock:<type>:<id>`.
  `@dovetail-ts/protocol` has the contract: `LockResource`, `lockId`, `lockRoom`, `isLock` and
  `LOCK_ACTIONS`. The wire protocol has no new message.
- A client asks for a lock with an HTTP request, as the notification endpoints do:
  `POST <path>/locks` with an action (`acquire`, `release` or `take-over`) and a target. The user
  comes from the `authenticate` hook, and must be able to write to the lock room (the
  `authorize` hook). Each server has a public `allows` call for that.
- A lock lasts 30 seconds, and the client of the holder renews it each third of that time. The
  server sends no message when the time of a lock ends: a store forgets the lock, and each
  client ends it from the `ttl` of the resource, 2 seconds late.
- A store has three calls (`take`, `get`, `drop`), with an atomic `take`. Rails and Django keep
  the locks in the cache: the first write is `unless_exist` (Rails) or `add` (Django).
- The holder is a user, not a client. Two tabs of one user share the lock.
- A take-over needs the `canTakeOver` rule of the host. The default refuses each user.
- The server must check the lock before a write: `heldBy` in Node,
  `Dovetail::Rails.lock!` in Rails and `locks.require` in Django.
- Field presence is client code only: the `field` of the presence state, the `presenceField`
  modifier and `<Dovetail::FieldPresence>`.
- OpenTelemetry: a span for each action with the outcome, and `traceparent` on the lock.

## Consequences

- The Rails and Django servers serve `/locks` with no setup. The Node server has `locks.fetch`,
  and the app mounts it, because the Node module has no dependency on an HTTP framework.
- A renew and a take-over on a cache store are two steps. Two requests at the same instant can
  each get an answer that says they have the lock. The next renew of one of them gets 409.
- With a cache that the processes do not share (as the memory cache), each process has its own
  locks. The guide says to use a shared cache.
- A client with a clock that runs at another speed ends a lock early or late. The server
  decides each request, so a write is safe.
