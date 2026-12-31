# Webhook inbox and outbox

A webhook is an HTTP request that one service sends to another when something occurs. This
module is the two sides of that for your app.

- The **inbox** takes the webhooks that other services send to your app. It checks the
  signature, takes each webhook only once, and gives it to your handler.
- The **outbox** sends the webhooks of your app. It signs each request, and tries again with a
  longer wait after each failure.
- Each webhook is a delivery that the members of a room see live: its state, its attempts and
  its last error. A user of your `canManage` rule can ask for one more attempt.

A delivery is a `webhook-delivery` resource in the [store feed](store-feed.md). Thus it works
on each transport and on each server, with no new message in the protocol.

See it in the [stories](https://ember-workbench.dev/dovetail/stories/): `Dovetail/WebhookLog/Live` runs a real server in the page, with a receiver that you can stop.

## The delivery resource

```json
{
  "type": "webhook-delivery",
  "id": "6f0b2c1e-8a41-4d0e-b7a5-2f8f6f1f9a10",
  "attributes": {
    "direction": "out",
    "state": "retrying",
    "event": "invoice.paid",
    "peer": "crm",
    "url": "https://crm.example.com/hooks",
    "attempts": 2,
    "maxAttempts": 6,
    "status": 503,
    "error": "HTTP 503",
    "createdAt": "2026-12-11T09:00:00.000Z",
    "nextAttemptAt": "2026-12-11T09:00:35.000Z",
    "finishedAt": null,
    "durationMs": 120,
    "traceparent": null
  }
}
```

- `direction` is `in` (the inbox) or `out` (the outbox). `peer` is the name of the other side:
  the source of the inbox, or the endpoint of the outbox.
- The state is `pending`, `retrying`, `delivered` or `failed`.
- The resource never has the body of the webhook, its headers or a secret. `url` has no query
  and no password, because they can have a key.
- The id of an inbox delivery is `<source>:<the id that the sender gave>`.
- The deliveries go to the room `webhooks` (the option `rooms`). Your `authorize` hook decides
  who joins it. Give the room only to the users that can see the names of your events.
- A member that joins gets the newest 100 deliveries (`limit`). A finished delivery stays 7
  days (`keep`).

## The inbox

The sender sends its webhooks to `POST <path>/webhooks/<source>`. Give that URL to the service.

1. The inbox checks the signature with the verifier of the source. A bad signature gets 401,
   and nothing is kept.
2. It keeps the delivery. When a delivery with the same id is there, it answers 200 with
   `{ "meta": { "duplicate": true } }` and does no work. A sender sends a webhook again when it
   gets no answer in time, so this step makes your handler safe.
3. It runs your handler. The delivery is `delivered`, or `failed` when the handler raises an
   error. The answer is 200 in the two cases, so the sender does not send the webhook again. A
   user can run the handler of a failed delivery again with Retry.

The verifiers that come with the module:

| Verifier   | Sender                                                             | Headers                                                      |
| ---------- | ------------------------------------------------------------------ | ------------------------------------------------------------ |
| `standard` | [Standard Webhooks](https://www.standardwebhooks.com), as Dovetail | `webhook-id`, `webhook-timestamp`, `webhook-signature`       |
| `github`   | GitHub                                                             | `X-Hub-Signature-256`, `X-GitHub-Delivery`, `X-GitHub-Event` |
| `stripe`   | Stripe                                                             | `Stripe-Signature`                                           |

`standard` and `stripe` refuse a signature that is more than 5 minutes old. Your own verifier
is a function that gets the headers, the body as it came and the time. It gives the id and the
event of the webhook, or nothing to refuse the request.

The inbox must get the body as the sender sent it, byte for byte. Thus the endpoint of the
module reads the body itself: do not parse it before.

## The outbox

`send` keeps a delivery, publishes it, and plans the first attempt. It does not wait for the
receiver, so call it in a request or in a job.

- The request is a `POST` with the JSON body `{ "type": <event>, "timestamp": ..., "data":
<payload> }`, and the headers `webhook-id`, `webhook-timestamp` and `webhook-signature` of
  Standard Webhooks. The receiver checks the signature with the same secret. A secret is
  `whsec_<Base64>`, or text.
- The id of the delivery is the `webhook-id`. It is the same for each attempt, so the receiver
  can take the webhook only once.
- An answer with a status from 200 to 299 is a success. Each other status, an error of the
  network and no answer in 10 seconds (`timeout`) are a failure. The outbox does not follow a
  redirect.
- After a failure, the next attempt comes after 5 seconds, 30 seconds, 5 minutes, 30 minutes
  and 2 hours (`backoff`). After the last one, the delivery is `failed`.
- By default the outbox sends only to a public `https` URL with a host name. It refuses an IP
  address, `localhost` and a local name. This is important when your customers give the URLs.
  The rule reads the name only, and does not look it up: read [Safety](#safety).
- An endpoint has a name, a URL and a secret. For the endpoints that your customers add, give
  a function that finds an endpoint by its name in your database.

## The HTTP endpoint

`POST <path>/webhooks`, with `Authorization: Bearer <token>` and a JSON body:

```json
{ "action": "retry", "id": "6f0b2c1e-8a41-4d0e-b7a5-2f8f6f1f9a10" }
```

The answer is 200 with the delivery in `data`, after the attempt.

- 401: the token is not valid. 403: your `canManage` rule does not let the user ask. With no
  rule, no user can.
- 404: there is no such delivery. 400: the request is not valid. 413: the request is too
  large.

## Rails

```bash
bin/rails generate dovetail:webhooks
bin/rails db:migrate
```

`mount Dovetail::Rails.app => "/dovetail"` serves `POST /dovetail/webhooks/<source>` and
`POST /dovetail/webhooks`. The deliveries are in the table `dovetail_webhooks`. Each attempt of
the outbox is an ActiveJob job (`Dovetail::Rails::WebhookAttemptJob`), so your job queue keeps
the attempts when a process stops.

```ruby
# config/initializers/dovetail.rb
Dovetail::Rails.configure do |config|
  config.webhook_manage = ->(user, delivery) { user.admin? }
  config.webhook_endpoints = lambda do |name|
    endpoint = WebhookEndpoint.find_by(name: name)
    endpoint && { url: endpoint.url, secret: endpoint.secret }
  end
end

Rails.application.config.after_initialize do
  hooks = Dovetail::Rails.webhooks
  hooks.source("stripe", verify: Dovetail::Webhooks::Signature.stripe(ENV.fetch("STRIPE_WEBHOOK_SECRET"))) do |webhook|
    Billing.handle(webhook[:event], webhook[:payload])
  end
  hooks.endpoint("crm", url: "https://crm.example.com/hooks", secret: ENV.fetch("CRM_WEBHOOK_SECRET"))
end
```

```ruby
Dovetail::Rails.webhooks.deliver("crm", event: "invoice.paid", payload: { id: invoice.id })
```

- The handler gets a hash with `:id`, `:event`, `:body` (the text), `:payload` (the parsed
  JSON) and `:delivery`.
- `Dovetail::Rails.webhooks` also has `retry(id)`, `get(id)` and `resume` (it plans a job for
  each attempt that is due: call it from a schedule when your queue can lose jobs).
- `Dovetail::Rails::RecordWebhookStore.new.sweep` deletes the deliveries that are expired. Call
  it from a schedule.
- `config.webhook_rooms`, `config.webhook_backoff`, `config.webhook_timeout`,
  `config.webhook_keep`, `config.webhook_max_body`, `config.webhook_allow_url`,
  `config.webhook_scheduler`, `config.webhook_http` and `config.webhook_store` set the other
  options.
- A Rails app has protection against CSRF for its own controllers. The routes of
  `Dovetail::Rails.app` are a Rack app, so that protection does not stop a webhook.

## Django

```bash
python manage.py migrate
python manage.py dovetail_webhooks
```

The ASGI app of `dovetail_django.asgi` serves `POST /dovetail/webhooks/<source>` and
`POST /dovetail/webhooks`. The deliveries are in the table `dovetail_webhooks`.
`manage.py dovetail_webhooks` is the worker of the outbox: it makes the attempts that are due,
each 5 seconds (`--interval`), and deletes the deliveries that are expired. Run one next to
your web server. When two run at the same time, for example in a deploy, only one of them makes
each attempt. When a worker stops in an attempt, a worker makes that attempt again after the
timeout and 60 seconds.

```python
# settings.py
DOVETAIL = {
    "WEBHOOKS": {
        "SOURCES": {
            "stripe": {
                "VERIFY": "stripe",
                "SECRET": os.environ["STRIPE_WEBHOOK_SECRET"],
                "HANDLE": "billing.hooks.handle",
            },
        },
        "ENDPOINTS": {
            "crm": {"URL": "https://crm.example.com/hooks", "SECRET": os.environ["CRM_WEBHOOK_SECRET"]},
        },
        "MANAGE": "billing.hooks.can_manage",
    },
}
```

```python
from dovetail_django import webhooks

webhooks.send("crm", event="invoice.paid", payload={"id": invoice.pk})
```

- The handler gets a dict with `id`, `event`, `body` (the text), `payload` (the parsed JSON)
  and `delivery`. A sync handler runs in a thread, so it can use the ORM.
- `webhooks.send`, `webhooks.retry`, `webhooks.get` and `webhooks.run_due` are for sync code,
  and `asend`, `aretry`, `aget` and `arun_due` for async code.
- `"SCHEDULER"` changes how an attempt starts. With no value, the worker makes the attempts.
  `"loop"` runs them as tasks in the event loop, for an app with one async process. A function
  gets `(id, time)`: use it to start a Celery task with an ETA that calls
  `webhooks.hub().attempt(id)`.
- `"ENDPOINT"` is a function, or its dotted path, that gives `{"url", "secret"}` for a name
  that `"ENDPOINTS"` does not have.
- `"ROOMS"`, `"BACKOFF"`, `"TIMEOUT"`, `"KEEP"`, `"LIMIT"`, `"MAX_BODY"`, `"ALLOW_URL"`,
  `"HTTP"` and `"STORE"` set the other options.

## Node

```ts
import { stripeWebhook, webhooks } from '@dovetail-ts/server'

const hooks = webhooks(server, { canManage: user => user.admin })
hooks.source('stripe', {
  verify: stripeWebhook(process.env.STRIPE_WEBHOOK_SECRET),
  handle: webhook => billing.handle(webhook.event, webhook.payload),
})
hooks.endpoint('crm', {
  url: 'https://crm.example.com/hooks',
  secret: process.env.CRM_WEBHOOK_SECRET,
})

// Hono
app.post('/dovetail/webhooks/:source', c => hooks.receive(c.req.param('source'), c.req.raw))
app.post('/dovetail/webhooks', c => hooks.fetch(c.req.raw))

await hooks.send('crm', { event: 'invoice.paid', payload: { id: invoice.id } })
await hooks.resume() // when the process starts
```

- `receive` and `fetch` take a `Request` and give a `Response`, so they work in each framework
  with the Fetch API.
- The attempts are timers of the process. `resume()` plans the attempts that are due in the
  store, so call it when the process starts.
- The default store is `MemoryWebhookStore`, for one process and for tests. For production,
  give a `WebhookStore` on your database (`create`, `save`, `load`, `list` and `due`). `create`
  must refuse a second delivery with one id in one step, as a unique index does: the inbox
  uses it to take a webhook only once.
- `standardWebhook(secret)`, `githubWebhook(secret)` and `stripeWebhook(secret)` are the
  verifiers, and `signWebhook` makes a signature.

## Ember

Tell the service where the endpoint is. Only the Retry button needs it:

```ts
await this.dovetail.configure({
  transport,
  user,
  getToken,
  webhooks: { url: '/dovetail/webhooks' },
})
```

```gts
import Component from '@glimmer/component'
import { service } from '@ember/service'
import { WebhookLog } from '@dovetail-ts/ember'
import type { DovetailService } from '@dovetail-ts/ember'

export default class WebhookSettings extends Component {
  @service declare dovetail: DovetailService

  webhooks = this.dovetail.webhooks(this)

  <template>
    <WebhookLog @deliveries={{this.webhooks.deliveries}} @onRetry={{this.webhooks.retry}} />
  </template>
}
```

`<Dovetail::WebhookLog>` shows the deliveries, the newest first: "Received" or "Sent", the
event, the other side, the state, the attempts, the HTTP status, the time of the next attempt
and the last error.

- With `@onRetry`, a delivery that is `failed` or `retrying` has a Retry button.
- `@deliveries` takes each list of deliveries: `this.webhooks.failed` shows only the failures,
  and `this.webhooks.inbox` and `this.webhooks.outbox` show one direction.
- The block form adds content below each delivery, as a link to its trace.
- `@formatTime` changes the text of a time.
- A hidden live region says the newest change.

`LiveWebhooks` has the tracked `deliveries`, `inbox`, `outbox`, `failed`, `waiting` and
`error`, and the calls `get(id)`, `retry(id)` and `onFail(listener)`. `dovetail.webhooks(this,
rooms)` reads other rooms than `webhooks`.

This sample is a test of this guide. It runs a real server in the page:

```gts
const page = inPageServer({
  authenticate: token => (token ? { id: token } : null),
  authorize: () => true,
})
// The receiver of this sample is a function. It is down at first.
let receiver = 503
const outbox = webhooks(page.server, {
  canManage: user => user.id === 'u1',
  fetch: () => Promise.resolve(new Response(null, { status: receiver })),
})
outbox.endpoint('crm', { url: 'https://crm.example.com/hooks', secret: 'whsec_c2VjcmV0' })
const dovetail = await configureDovetail(this.owner, page, {
  getToken: () => 'u1',
  webhooks: {
    url: '/dovetail/webhooks',
    // The requests go to the webhook endpoint of the server in the page.
    fetch: (url, init) => outbox.fetch(new Request(new URL(url, location.href), init)),
  },
})
const live = dovetail.webhooks(this.owner)
await render(
  <template><WebhookLog @deliveries={{live.deliveries}} @onRetry={{live.retry}} /></template>,
)

// The app sends a webhook. The first attempt fails, so the outbox plans one more.
await outbox.send('crm', { event: 'invoice.paid', payload: { id: 7 } })
const log = new WebhookLogHarness(ember())
await log.states.should.deep.equal(['retrying'])
await log.delivery(0).attempts.should.equal('Attempt 1 of 6')
await log.delivery(0).error.should.equal('HTTP 503')

// The receiver is back, and the user clicks Retry.
receiver = 200
await log.delivery(0).retry()
await log.states.should.deep.equal(['delivered'])
await log.delivery(0).status.should.equal('HTTP 200')
```

## Safety

- Keep each secret on the server. A delivery in the feed has no secret, no header and no body.
- The signature of the inbox proves who sent a webhook, and the limit of 5 minutes stops an
  old request that someone sends again. The id stops a second copy.
- The default rule of the outbox reads only the host name of a URL. A name can point to an
  address in your network. When your customers give the URLs, also stop the requests of your
  servers to your private network, with a proxy for outgoing requests or a rule of the
  network.
- The body of an inbox webhook is 1 MB at most (`maxBody`).
- An error message of your handler goes to the room, in `error`. Put no secret in the message
  of an error.

## OpenTelemetry and Benchdog

The module uses only the OpenTelemetry API, and only when your app has it.

- Each attempt of the outbox is a span with the name `webhook send <endpoint>`. The request
  has the `traceparent` header of that span, so the trace continues in a receiver that reads
  it.
- Each run of a handler of the inbox is a span with the name `webhook receive <source>`. It
  continues the trace of the `traceparent` header of the sender, when the request has one.
- The spans have the attributes `dovetail.webhook.id`, `dovetail.webhook.direction`,
  `dovetail.webhook.peer`, `dovetail.webhook.attempt`, `dovetail.webhook.event`,
  `dovetail.webhook.state` and `http.response.status_code`. A span never has the body of a
  webhook.
- A delivery keeps the `traceparent` of the code that sent it, so an attempt that a job makes
  hours later is in the same trace.

- Node: give the API to the module, `webhooks(server, { otel })`, with
  `import * as otel from '@opentelemetry/api'`.
- Rails and Django: no code. The module finds the API when the app has it.

Benchdog Observe reads OpenTelemetry, so it shows these spans with no more code. The module has
no dependency on Benchdog.

## Tests

`WebhookLogHarness` of `@dovetail-ts/test-support` reads the log: `state()`, `names()`,
`states()`, `emptyText()`, `announcement()` and `delivery(index)`. A delivery is a
`WebhookDeliveryHarness`: `state()`, `name()`, `direction()`, `directionLabel()`, `peer()`,
`stateLabel()`, `url()`, `attempts()`, `status()`, `nextAttempt()`, `error()`, `more()`,
`canRetry()`, `retryLabel()` and `retry()`. Read [Harnesses](../testing/harnesses.md).
