# Rails

Two gems give Dovetail to Ruby apps:

- `dovetail`: the protocol, rooms, the store feed, the doc relay, awareness and notifications,
  for any Rack app.
- `dovetail-rails`: an ActionCable channel, WebSocket and SSE endpoints, model macros, the auth
  hooks and a generator. It passes the [conformance suite](conformance.md) over a real
  ActionCable server, over WebSocket and over SSE.

## Install

```bash
bundle add dovetail-rails
bin/rails generate dovetail:install
bin/rails db:migrate
```

The generator writes two files:

- `config/initializers/dovetail.rb`, with the hooks.
- A migration of the `dovetail_notifications` table.

## Configure the hooks

```ruby
# config/initializers/dovetail.rb
Dovetail::Rails.configure do |config|
  # The token is "<user id>.<secret>". The table keeps only the SHA-256 digest of the secret.
  config.authenticate = lambda do |token|
    id, secret = token.to_s.split(".", 2)
    next nil if id.blank? || secret.blank?

    user = User.find_by(id: id)
    digest = Digest::SHA256.hexdigest(secret)
    user if user&.dovetail_token_digest &&
            ActiveSupport::SecurityUtils.secure_compare(user.dovetail_token_digest, digest)
  end
  config.authorize = ->(user, room, action) { user.can?(action, room) }
  config.handle_write = ->(write) { { ok: true } } # write: { user:, session:, id:, room:, op: }
  config.notifications = Dovetail::Rails::RecordNotificationStore.new
  config.on_session_end = ->(info) { Rails.logger.info("left #{info[:rooms]}") }
end
```

The options are the options of `Dovetail::Server`: `authenticate`, `authorize`, `handle_write`,
`docs`, `merge_updates`, `notifications`, `limits`, `awareness_timeout`, `fanout`, `feed_log`,
`on_error`, `on_session_end`, `allow_anonymous`, `validate_update`, `authorize_awareness` and
`on_warning`. They work as the hooks of the [Node server](node-server.md). Rails notes:

- `authorize` allows only when it gives `true`. Without it, a server with `authenticate` warns at
  the start through `on_warning` (default `warn`).
- `authorize_awareness: ->(user, room, state) { state }` gives the awareness state to relay, or
  false to refuse it. Without it, the server sets `state["user"]["id"]` to the id of the user.
- `validate_update: ->(update, context) { true }` gets the bytes of each doc update. False or an
  exception refuses the update with `invalid-message`.
- The write hash of `handle_write` has the write `id`. Skip a resend with the same id.
- `on_session_end` gets a hash with `:id`, `:user` and `:rooms` one time, when the channel
  unsubscribes. An exception of the hook goes to `on_error`.

Never give a blank token to a database query. Keep the blank check in `authenticate`, as the
example does. Read [Security](security.md) before you go to production.

## Pick a transport

A Rails app speaks three transports. The members of a room get each broadcast, whatever their
transport.

| Transport   | Package                        | URL             |
| ----------- | ------------------------------ | --------------- |
| ActionCable | `@dovetail-ts/transport-cable` | `/cable`        |
| WebSocket   | `@dovetail-ts/transport-ws`    | `/dovetail/ws`  |
| SSE         | `@dovetail-ts/transport-sse`   | `/dovetail/sse` |

Use ActionCable when your app has it. Use WebSocket or SSE when the client must work with a Node
server, a Django server or a FastAPI server too, with no change.

## The channel

The client uses `@dovetail-ts/transport-cable`, which subscribes to `Dovetail::Channel`:

```ts
import { CableTransport } from '@dovetail-ts/transport-cable'

const transport = () => new CableTransport({ url: 'wss://example.com/cable' })
```

`receive` is the only action of the channel. Each frame is the string field `frame` of the cable
data. The gem checks the size before it parses the JSON.

## The WebSocket and SSE endpoints

Mount `Dovetail::Rails.app`. It has the routes of the [Node server](node-server.md):

```ruby
# config/routes.rb
mount Dovetail::Rails.app => "/dovetail"
```

```ts
import { WebSocketTransport } from '@dovetail-ts/transport-ws'

const transport = () => new WebSocketTransport({ url: 'wss://example.com/dovetail/ws' })
```

| Route                          | What it does                                                     |
| ------------------------------ | ---------------------------------------------------------------- |
| `GET /ws`                      | The WebSocket endpoint.                                          |
| `GET /sse`                     | The SSE stream. Its first event is `open` with `{ connection }`. |
| `POST /sse`                    | One client frame, with the `Dovetail-Connection` header.         |
| `GET /notifications`           | A page of the notifications of the user.                         |
| `POST /notifications/read-all` | Marks each unread notification as read.                          |

- The Rack server must give the socket of a request (`rack.hijack`). Puma does.
- One thread of the process reads and writes each socket. The frames run on a pool of 4 threads,
  in the executor of the Rails app. Set the size with `config.endpoint_workers`. Each thread can
  use one database connection.
- The frames of one connection run in order.
- A broadcast goes through the pubsub of ActionCable. So `config/cable.yml` is the configuration
  of these endpoints too.
- The endpoints do not check the `Origin` header. Authenticate with the token of the `hello`
  frame, not with a cookie.

`config.limits` takes four more limits for these endpoints:

| Limit                | Default | What it limits                                                                 |
| -------------------- | ------- | ------------------------------------------------------------------------------ |
| `max_connections`    | 10000   | The open WebSocket and SSE connections of one process. Over it: 1013 or 503.   |
| `max_buffered_bytes` | 4 MiB   | The bytes that wait to go to one client. Over it, the connection ends.         |
| `ping_ms`            | 30000   | The time between two WebSocket pings. A socket with no pong in that time ends. |
| `hello_timeout_ms`   | 10000   | The time for the `hello` of a new connection. Then it closes with 1008.        |

A WebSocket frame over `max_message_bytes` closes the socket with 1009. A POST over it gets 413.

### SSE with more than one process

With the async adapter of ActionCable, a `POST /sse` for an unknown stream gets 404, and a POST
with another `Authorization` header gets 403.

With an adapter that reaches each process (as Redis), a POST can arrive in a process that does
not have the stream. So each POST goes through the pubsub to the process of its stream:

- The POST gets 202, also for an unknown stream.
- A POST with another `Authorization` header ends the stream.
- The pubsub carries the SHA-256 of the header, and never the header.

## broadcasts_dovetail

`broadcasts_dovetail` sends a record to the store feed after each commit, and a delete after a
destroy:

```ruby
class Note < ApplicationRecord
  broadcasts_dovetail to: ->(note) { "note:#{note.id}" }, attributes: %i[title body updated_at]
end
```

- `to` is a room, a list of rooms, a method name or a proc.
- `type` is the JSON:API type. The default is the model name, as `note`.
- `attributes` is the allowlist of the attributes to send, with camelCase keys in the document.
- `document` is a proc that makes the document.
- Give `attributes` or `document`. There is no default of "each column", so a secret column
  never goes to the feed by mistake.

## notifies_dovetail

`notifies_dovetail` notifies users after the commit of a new record:

```ruby
class Comment < ApplicationRecord
  notifies_dovetail to: :recipient, verb: "commented", actor: :author, target: :note
end
```

- `to` gives a user or a list of users (records or ids).
- `actor` and `target` give a record or a JSON:API identifier. `target` is the record by default.
- Each option is a method name, a proc or a value. `on` is the commit event (`:create` by default).

To notify from other code, call `Dovetail::Rails.notify`:

```ruby
Dovetail::Rails.notify(user, verb: "mentioned", actor: author, target: note)
```

## The notification routes

`Dovetail::Rails.app` has the notification routes for the inbox, under `/notifications`. With the
mount at `/dovetail`, give the inbox `url: '/dovetail'`.

To mount the notification routes alone, use `Dovetail::Rails.notifications_app`:

```ruby
# config/routes.rb
mount Dovetail::Rails.notifications_app, at: "/dovetail/notifications"
```

That app has `GET /` (a page of notifications) and `POST /read-all`.

## The known limits

- A broadcast goes through ActionCable, so each process gets it (`CableFanout`).
- The feed cursors come from `Rails.cache` (`CacheFeedLog`). The cache must have an atomic
  `increment`.
- A custom feed log has `append(room, ops)`, `cursor(room)` and `since(room, seq)`. `since` must
  give nil when it does not have each entry after `seq`, so the join gets `reset: true`.
- `Dovetail::MemoryFeedLog.new(history: 1000, history_bytes: 1 MiB)` and the other memory stores
  of the `dovetail` gem are for development and tests only.
- The channel has no socket limits (connections, frame rate, buffered bytes). ActionCable owns
  its sockets: set the limits there, or in a proxy. The WebSocket and SSE endpoints have the
  limits of the table above, but no frame rate limit.
- When the cache does not have each op after the `since` of a join, the `ack` has `reset: true`.
  Read [The store feed](../features/store-feed.md).
- The process runs one sweep of the old awareness states each 5 s.
- ActionCable logs the data of each action. The channel hides the token of a `hello` frame in
  that log line (`"token":"[FILTERED]"`).
- ActionCable can run two frames in a different order. `@dovetail-ts/transport-cable` numbers each
  frame (`seq`), and the channel runs the frames of a connection in that order. A frame with no
  number runs at once.
- With the Redis adapter, `stream_from` subscribes after the `ack` of a join goes out. A feed in
  that short time does not reach the new member.
- The awareness states and the default doc store are in the memory of each process. Give
  `config.docs` a shared store when you run more than one cable process.
- The gems speak protocol version 1 only, so they do not carry the `signal` frame of calls. A
  call on Rails goes to `left` at `join()`, with the error `CALLS_UNAVAILABLE`. Read
  [Calls](../features/calls.md).

## Rack without Rails

The `dovetail` gem has the same server for any Rack app:

```ruby
server = Dovetail::Server.new(
  # The token is "<user id>.<secret>". The table keeps only the SHA-256 digest of the secret.
  authenticate: lambda do |token|
    id, secret = token.to_s.split(".", 2)
    next nil if id.to_s.empty? || secret.to_s.empty?

    user = User.find_by(id: id)
    user if user&.token_digest && OpenSSL.secure_compare(user.token_digest, Digest::SHA256.hexdigest(secret))
  end,
  authorize: ->(user, room, action) { true },
  handle_write: ->(write) { { ok: true } }
)

session = server.connect(sink) # sink: send_text(text), close(code, reason)
session.receive(frame)         # each frame from the wire
session.closed                 # when the wire closes

server.publish("note:1", { "data" => { "type" => "note", "id" => "1" } })
```

`Dovetail::NotificationsApp` is the Rack app of the notification routes. Call
`server.sweep_awareness` from time to time to remove old awareness states.
