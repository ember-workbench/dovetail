# dovetail-rails

The Rails gem of [Dovetail](https://ember-workbench.dev/dovetail/): an ActionCable channel,
WebSocket and SSE endpoints, model broadcast, notifications, the auth hooks and a generator. It
passes `@dovetail-ts/conformance` over a real ActionCable server, over WebSocket and over SSE.

```bash
bin/rails generate dovetail:install   # the initializer and the notifications table
```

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
  config.notifications = Dovetail::Rails::RecordNotificationStore.new
  config.on_session_end = ->(info) { Rails.logger.info("left #{info[:rooms]}") } # when a channel unsubscribes
end

# config/routes.rb: /dovetail/ws, /dovetail/sse and /dovetail/notifications
mount Dovetail::Rails.app => "/dovetail"

class Note < ApplicationRecord
  broadcasts_dovetail to: ->(note) { "note:#{note.id}" }, attributes: %i[title body updated_at]
end

class Comment < ApplicationRecord
  notifies_dovetail to: :recipient, verb: "commented", actor: :author, target: :note
end

Dovetail::Rails.notify(user, verb: "mentioned", actor: author, target: note)
```

Never give a missing or blank token to a database query: `User.find_by(dovetail_token: nil)`
finds the first user with no token. The server refuses a missing or blank token before it calls
`authenticate`, unless `config.allow_anonymous = true`. Keep the check in the hook too.

`broadcasts_dovetail` needs `attributes:` (an allowlist) or `document:`. It never sends each
column of the record.

The client uses one of three transports:

| Transport   | Package                        | URL                 |
| ----------- | ------------------------------ | ------------------- |
| ActionCable | `@dovetail-ts/transport-cable` | `/cable`            |
| WebSocket   | `@dovetail-ts/transport-ws`    | `/dovetail/ws`      |
| SSE         | `@dovetail-ts/transport-sse`   | `/dovetail/sse`     |

`@dovetail-ts/transport-cable` subscribes to `Dovetail::Channel`. The other two transports use
`Dovetail::Rails.app`, which has the routes of the Node server (ADR 0032). The members of a room
get each broadcast, whatever their transport.

## The WebSocket and SSE endpoints

`Dovetail::Rails.app` is a Rack app:

- `GET /ws`: the WebSocket endpoint.
- `GET /sse` and `POST /sse`: the SSE endpoint. Each POST names its stream in the
  `Dovetail-Connection` header, and has the `Authorization` header of the stream.
- `GET /notifications` and `POST /notifications/read-all`: the notification endpoints.
  `Dovetail::Rails.notifications_app` is still there, to mount them alone.

The rules:

- The Rack server must give the socket of a request (`rack.hijack`). Puma does.
- One thread of the process reads and writes each socket. The frames run on a pool of 4 threads
  (`config.endpoint_workers`), in the executor of the Rails app. Each thread can use one database
  connection. The frames of one connection run in order.
- A broadcast goes through the pubsub of ActionCable, so `config/cable.yml` is the configuration
  of these endpoints too.
- With a pubsub adapter that reaches each process (as Redis), each `POST /sse` goes through the
  pubsub to the process of its stream. Then the POST gets 202 also for an unknown stream, and a
  POST with another `Authorization` header ends the stream. With the async adapter, the POST
  gets 404 or 403.
- The endpoints do not check the `Origin` header. Authenticate with the token of the `hello`
  frame, not with a cookie.

`config.limits` takes four more limits for these endpoints:

| Limit                | Default | What it limits                                                               |
| -------------------- | ------- | ---------------------------------------------------------------------------- |
| `max_connections`    | 10000   | The open WebSocket and SSE connections of one process. Over it: 1013 or 503. |
| `max_buffered_bytes` | 4 MiB   | The bytes that wait to go to one client. Over it, the connection ends.       |
| `ping_ms`            | 30000   | The time between two WebSocket pings. A socket with no pong in that time ends. |
| `hello_timeout_ms`   | 10000   | The time for the `hello` of a new connection. Then it closes with 1008.      |

A WebSocket frame or a POST over `max_message_bytes` closes the socket with 1009, or gets 413.

- A broadcast goes through ActionCable, so each process gets it (`CableFanout`).
- The feed cursors come from `Rails.cache` (`CacheFeedLog`). The cache must have an atomic
  `increment`.
- When the cache does not have each op after the `since` of a join (an entry expired, the
  cursor is older than the history, or the cache was cleared), the `ack` has `reset: true` and
  the client loads the room again.
- The process runs one sweep of the old awareness states each 5 s, when the server starts.
- ActionCable logs the data of each action. The channel hides the token of a `hello` frame in
  that log line (`"token":"[FILTERED]"`).
- ActionCable runs the actions of a connection on a worker pool, so two frames can arrive in a
  different order. `@dovetail-ts/transport-cable` numbers each frame (`seq`), and the channel
  runs the frames of a connection in that order. A frame with no number runs at once.
- The `ack` of a join goes out only when the stream of the room is live (the pubsub adapter
  confirms the subscription). Thus a new member gets each broadcast after the join, with each
  adapter. The order of a broadcast and the `ack` is fixed only with a worker pool of 1 (see
  above).
- The awareness states and the default doc store are in the memory of each process. Give
  `config.docs` a shared store when you run more than one cable process.
