# dovetail

The Ruby gem of [Dovetail](https://ember-workbench.dev/dovetail/): the protocol, rooms, the store
feed, the doc relay, awareness and notifications, for any Rack app. For Rails, use `dovetail-rails`.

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
  handle_write: ->(write) { { ok: true } }, # write: { user:, session:, id:, room:, op: }
  on_session_end: ->(info) { }              # info: { id:, user:, rooms: }, once at the close
)

session = server.connect(sink) # sink: send_text(text), close(code, reason)
session.receive(frame)         # each frame from the wire
session.closed                 # when the wire closes

server.publish("note:1", { "data" => { "type" => "note", "id" => "1" } })
server.notify("u2", verb: "commented", actor: { "type" => "user", "id" => "u1" },
                    target: { "type" => "note", "id" => "1" })
```

| Part                            |                                                                   |
| ------------------------------- | ----------------------------------------------------------------- |
| `Dovetail::Protocol.parse`      | The trust boundary. The same checks and limits as `parseMessage`. |
| `Dovetail::Server`              | The rules of `docs/protocol.md` and ADR 0012, as the Node server. |
| `Dovetail::NotificationsApp`    | A Rack app: `GET /` (a page of notifications) and `POST /read-all`. |
| `MemoryNotificationStore`, `MemoryDocPersistence`, `MemoryFeedLog`, `LocalFanout` | The memory defaults, for development and tests only. |

Call `server.sweep_awareness` from time to time to remove old awareness states.

`handle_write` gets the id of the write (`id:`). A resend after a reconnect has the same id, so
the host can skip a write that it applied. `validate_update: ->(bytes, context) { true }` checks
each doc update before the server stores it; false or an exception refuses it with
`invalid-message`. When `merge_updates` raises, the sync sends the stored updates one by one.

A fanout has `join(session, room) { ... }`, `leave(session, room)` and
`deliver(room, message, except:)`. `join` calls its block when the session gets the broadcasts of
the room. The server sends the `ack` of the join in the block, so a new member gets each frame
after the `ack`. `LocalFanout` calls the block at once. `Dovetail::Rails::CableFanout` calls it
when ActionCable confirms the stream.

A feed log has `append(room, ops)`, `cursor(room)` and `since(room, seq)`. `since` gives the
entries `[seq, op]` after `seq`, or nil when it does not have each of them. Then the `ack` of the
join has `reset: true` and no feed follows, so the client loads the room again. The first cursor
of a room comes from the clock (in microseconds), so a cursor of an earlier process never matches
a new op. `MemoryFeedLog.new(history: 1000, history_bytes: 1 MiB)` limits each room.
`MemoryDocPersistence.new(max_doc_bytes: 16 MiB)` refuses a larger document with `too-large`.

`authorize` allows only when it gives `true`. Without it, a server with `authenticate` warns at
the start (`on_warning:`, default `warn`). `authorize_awareness: ->(user, room, state) { state }`
gives the awareness state to relay, or false to refuse it. Without it, the server sets
`state["user"]["id"]` to the id of the user. `Dovetail::Protocol.parse` never raises: it refuses
a string that is not valid UTF-8, counts the length of a name in UTF-16 units and checks the
range of each field of a date-time, as `parseMessage` does.
