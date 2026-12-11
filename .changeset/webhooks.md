---
'@dovetail-ts/protocol': minor
'@dovetail-ts/server': minor
'@dovetail-ts/ember': minor
'@dovetail-ts/test-support': minor
---

Webhook inbox and outbox (ADR 0035): the app takes the signed webhooks of other services only
once, sends its own with retries, and the members of a room see each delivery live.

- `@dovetail-ts/protocol` has the `webhook-delivery` resource: `WebhookDeliveryResource`,
  `isWebhookDelivery`, `isWebhookFinished` and `webhookUrlLabel`.
- `@dovetail-ts/server` has `webhooks(server)`, with `source`, `endpoint`, `receive`, `send`,
  `retry`, `get`, `resume` and `fetch` (the HTTP endpoint), the `WebhookStore` interface and
  `MemoryWebhookStore`, and the signatures `signWebhook`, `standardWebhook`, `githubWebhook`
  and `stripeWebhook`.
- `@dovetail-ts/ember` has `dovetail.webhooks(owner, rooms)` (`LiveWebhooks`) and
  `<Dovetail::WebhookLog>`.
- `@dovetail-ts/test-support` has `WebhookLogHarness` and `WebhookDeliveryHarness`.

The `dovetail` gem has `Dovetail::Webhooks::Hub` and `Dovetail::WebhooksApp`. The
`dovetail-rails` gem has `Dovetail::Rails.webhooks`, the generator `dovetail:webhooks` and the
`/webhooks` routes of `Dovetail::Rails.app`. `dovetail-sync` has `dovetail_sync.webhooks` and
the `/webhooks` routes of `DovetailASGI`, and `dovetail-django` has `dovetail_django.webhooks`,
a migration and the command `dovetail_webhooks`.
