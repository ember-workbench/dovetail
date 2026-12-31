# 0039: Webhook inbox and outbox

Date: 2026-12-11. State: accepted.

## Context

The maintainer asked for a webhook inbox and outbox as a module (ADR 0034): the app takes the
webhooks of other services and sends its own, the users see each delivery live, and the code
drops into a Rails, Django or Node app. The module must use OpenTelemetry and work with
Benchdog.

## Decision

- A delivery is a `webhook-delivery` resource in the store feed. `@dovetail-ts/protocol` has
  the contract: `WebhookDeliveryResource`, `isWebhookDelivery`, `isWebhookFinished` and
  `webhookUrlLabel`. The wire protocol has no new message.
- The resource has the direction, the state, the event, the name of the other side, the
  attempts, the HTTP status and the last error. It never has the body, the headers or a
  secret. The URL of an outbox delivery has no query and no password.
- The deliveries go to the room `webhooks` by default. The `authorize` hook decides who joins.
- The outbox signs each request as the Standard Webhooks specification says: the headers
  `webhook-id`, `webhook-timestamp` and `webhook-signature` (`v1,` and the Base64 of the
  HMAC-SHA256 of `id.timestamp.body`). The body is `{ type, timestamp, data }`. Thus a receiver
  uses a library that exists, and the inbox of one Dovetail app takes the outbox of another.
- The inbox has a verifier for each source: Standard Webhooks, GitHub and Stripe come with the
  module, and the app can give its own. A verifier gives the id and the event of a webhook.
- The inbox takes a webhook only once. The id of the delivery is `<source>:<id of the sender>`,
  and the store refuses a second delivery with one id in one step (`create`). In the database
  stores, a unique index is that step.
- The inbox answers 200 when it kept the webhook, also when the handler fails. A failed
  delivery stays, and a user runs the handler again. The other choice, an error status, makes
  the sender send again, and the id then stops the second copy before the handler: the handler
  never runs again. Thus the retry is in Dovetail and not in the sender.
- The outbox tries again after 5 seconds, 30 seconds, 5 minutes, 30 minutes and 2 hours, and
  then fails. It does not follow a redirect, and one attempt has 10 seconds.
- The outbox sends only to a URL that the `allowUrl` rule accepts. The default accepts a public
  `https` URL with a host name, and refuses an IP address, `localhost` and local names.
- A scheduler starts each attempt. Node and Python use a timer of the process, and `resume()`
  plans the attempts that are due in the store when a process starts. Rails uses an ActiveJob
  job. Django has a worker command (`manage.py dovetail_webhooks`) that reads the table, and
  the `SCHEDULER` setting for a Celery task or for tasks in the event loop.
- A client asks for one more attempt with an HTTP request, as the record locks do (ADR 0036):
  `POST <path>/webhooks` with the action `retry`. No user can ask until the host gives the
  `canManage` rule.
- A source sends to `POST <path>/webhooks/<source>`.
- OpenTelemetry: each attempt of the outbox is a span `webhook send <endpoint>`, and each run
  of a handler is a span `webhook receive <source>`, with ids, names, the state and the HTTP
  status only. The outbox sends the `traceparent` header. The inbox continues the trace of the
  `traceparent` header of the sender. The delivery has the `traceparent`.

## Consequences

- The Rails and Django servers serve the two routes with no setup after the migration. The
  Node server has `receive` and `fetch`, and the app mounts them.
- Rails needs a job queue for the outbox, and Django needs the worker or a scheduler. With
  none, a Django delivery stays `pending`.
- The default `allowUrl` rule reads the host name and does not look it up. A name that points
  to a private address passes it, and a name can change its address between two attempts. An
  app that sends to URLs of its customers must also stop the requests of its servers to its
  private network. The guide says so.
- More than one Django worker can run. A worker claims a delivery before it sends it: one
  `UPDATE` moves the time of the next attempt in the table, only while the delivery is due. When
  a worker stops in an attempt, the delivery is due again after the timeout and 60 seconds. Thus
  a receiver can still get a webhook twice, and it must check the `webhook-id`.
- The body of an outbox delivery and of an inbox webhook is in the store until the delivery
  expires (7 days after its end), so a retry has it. An app with data that must not stay
  gives a shorter `keep`.
- The timers of Node and Python are lost when the process stops. `resume()` finds the
  attempts again, but a delivery waits until then.
- The memory store of Node is for one process. An app with more processes gives a
  `WebhookStore` on its database.
- The inbox does not put the webhooks of one source in order, and the outbox does not send the
  deliveries of one endpoint in order.
- The module has no page to add endpoints. The app keeps the endpoints of its customers, and
  gives them with the `endpoints` function.
