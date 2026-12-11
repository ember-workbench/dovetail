---
'@dovetail-ts/protocol': minor
'@dovetail-ts/server': minor
'@dovetail-ts/ember': minor
'@dovetail-ts/test-support': minor
---

Audit trail (ADR 0031): the members of a room see who did what to a record, and when.

- `@dovetail-ts/protocol` has the `audit-event` resource: `AuditResource`, `auditRoom`,
  `auditCanonical` and `isAuditEvent`.
- `@dovetail-ts/server` has `auditTrail(server)`, with `record`, `list` and `verify`, the
  `AuditStore` interface and `MemoryAuditStore`.
- `@dovetail-ts/ember` has `dovetail.audit(owner, rooms)` (`LiveAudit`) and
  `<Dovetail::AuditTrail>`.
- `@dovetail-ts/test-support` has `AuditTrailHarness` and `AuditEventHarness`.

The `dovetail` gem has `Dovetail::Audit::Trail`. The `dovetail-rails` gem has `audits_dovetail`,
`Dovetail::Rails.audit` and the generator `dovetail:audit`. `dovetail-sync` has
`dovetail_sync.audit`, and `dovetail-django` has `dovetail_django.audit` with `audits` and
`ActorMiddleware`.
