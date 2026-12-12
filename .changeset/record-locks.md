---
'@dovetail-ts/protocol': minor
'@dovetail-ts/server': minor
'@dovetail-ts/ember': minor
'@dovetail-ts/test-support': minor
---

Record locks and field presence (ADR 0036): one user edits a record at a time, and each user
sees who is in each form field.

- `@dovetail-ts/protocol` has the `record-lock` resource: `LockResource`, `lockId`, `lockRoom`,
  `isLock` and `LOCK_ACTIONS`.
- `@dovetail-ts/server` has `recordLocks(server)`, with `acquire`, `release`, `takeOver`,
  `heldBy` and `fetch` (the HTTP endpoint), the `LockStore` interface and `MemoryLockStore`. The
  server has `allows(user, room, action)`.
- `@dovetail-ts/ember` has `dovetail.recordLock(owner, target)` (`LiveLock`),
  `<Dovetail::RecordLock>`, `<Dovetail::FieldPresence>`, the `presenceField` modifier and
  `fieldPeople`.
- `@dovetail-ts/test-support` has `RecordLockHarness`, `FieldPresenceHarness` and
  `PresenceFieldHarness`.

The `dovetail` gem has `Dovetail::Locks::Keeper` and `Dovetail::LocksApp`. The `dovetail-rails`
gem has `Dovetail::Rails.locks`, `Dovetail::Rails.lock!` and the `/locks` route of
`Dovetail::Rails.app`. `dovetail-sync` has `dovetail_sync.locks` and the `/locks` route of
`DovetailASGI`, and `dovetail-django` has `dovetail_django.locks`.
