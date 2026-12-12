# dovetail-sync

The Python package of [Dovetail](https://ember-workbench.dev/dovetail/): the protocol, rooms, the
store feed, the doc relay, awareness and notifications, for any asyncio app. It is the port of
the `dovetail` gem. Not released yet. For Django, use `dovetail-django`.

```python
import hashlib
import hmac

from dovetail_sync import Server


async def authenticate(token):
    # The token is "<user id>.<secret>". The table keeps only the SHA-256 digest of the secret.
    user_id, _, secret = token.partition(".")
    user = await User.find(user_id) if user_id and secret else None
    digest = hashlib.sha256(secret.encode()).hexdigest()
    if user and user.token_digest and hmac.compare_digest(user.token_digest, digest):
        return user
    return None


server = Server(
    authenticate=authenticate,                  # never called with a blank token
    authorize=lambda user, room, action: True,  # only True allows
    handle_write=lambda write: {"ok": True},    # write: user, session, id, room, op
    on_session_end=lambda info: None,           # info: id, user, rooms; once at the close
)

session = server.connect(sink)  # sink: async send_text(text), async close(code, reason)
await session.receive(frame)    # each frame from the wire
await session.closed()          # when the wire closes

await server.publish("note:1", {"data": {"type": "note", "id": "1"}})
await server.notify(
    "u2",
    verb="commented",
    actor={"type": "user", "id": "u1"},
    target={"type": "note", "id": "1"},
)
```

| Part                                                                              |                                                                     |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `dovetail_sync.protocol.parse`                                                    | The trust boundary. The same checks and limits as `parseMessage`.   |
| `Server`, `Session`                                                               | The rules of `docs/protocol.md` and ADR 0012, as the Node server.   |
| `handle_notifications`, `NotificationsApp`                                        | The notification endpoints, as a plain function and as an ASGI app. |
| `MemoryNotificationStore`, `MemoryDocPersistence`, `MemoryFeedLog`, `LocalFanout` | The memory defaults, for development and tests only.                |
| `dovetail_sync.socketio.attach`                                                   | The adapter for a python-socketio `AsyncServer`. Install the extra. |

## Install

```bash
pip install dovetail-sync
pip install "dovetail-sync[socketio]"  # with the Socket.IO adapter
```

The package needs Python 3.11 or later. It has no runtime dependency.

## Hooks and stores

Each hook and each store method can be a plain function or an `async def` function. The server
awaits an async one. It calls a plain one through `run_sync(fn, *args, **kwargs)`. Without
`run_sync`, it calls a plain one in the event loop. Django gives `sync_to_async`, so a plain hook
can use the ORM:

```python
server = Server(run_sync=lambda fn, *args, **kwargs: sync_to_async(fn)(*args, **kwargs))
```

`handle_write` gets the id of the write (`write["id"]`). A resend after a reconnect has the same
id, so the host can skip a write that it applied. It gives `{"ok": True}`, `{"ok": True,
"document": ...}` or `{"ok": False, "status": 422, "errors": [...]}`.

`validate_update(data, context)` checks each doc update (bytes) before the server stores it. False
or an exception refuses it with `invalid-message`. When `merge_updates(updates)` raises, the sync
sends the stored updates one by one.

`authorize` allows only when it gives `True`. Without it, a server with `authenticate` warns at the
start (`on_warning`, default `warnings.warn`). `authorize_awareness(user, room, state)` gives the
awareness state to relay, or False to refuse it. Without it, the server sets `state["user"]["id"]`
to the id of the user. An exception of a hook goes to `on_error`. The client gets an `internal`
error with no text of the exception.

## Sessions and the outbox

`session.receive(text)` runs the frames of one session one at a time, in order.
`session.send_message(message)` is a plain method: it puts the message on the outbox of the
session at once. One writer task gives the outbox to the sink, in order. So a relay cannot go
before the `ack` of a join, on each transport (ADR 0032). `await session.flush()` waits until the
sink has each message.

`session.close(code, reason)` closes the wire after the messages before it. A client that does not
read must not fill the memory of the server: over `max_buffered_bytes` (default 8 MiB) of waiting
messages, the session closes with 1013 `too slow`.

Use one server from one event loop.

## Fanout, feed log and awareness

A fanout has `async join(session, room, ready)`, `async leave(session, room)` and
`async deliver(room, message, except_=None)`. `join` awaits `ready()` when the session gets the
broadcasts of the room. The server sends the `ack` of the join in `ready`. A relay that comes
before the `ack` waits, and goes out after the `ack` and the feed of the join. `LocalFanout` calls
`ready` at once.

A feed log has `append(room, ops)`, `cursor(room)` and `since(room, seq)`. `since` gives the
entries `(seq, op)` after `seq`, or None when it does not have each of them. Then the `ack` of
the join has `reset: true` and no feed follows, so the client loads the room again. The first
cursor of a room comes from the clock (in microseconds), so a cursor of an earlier process never
matches a new op. `MemoryFeedLog(history=1000, history_bytes=1 MiB)` limits each room.
`MemoryDocPersistence(max_doc_bytes=16 MiB)` refuses a larger document with `too-large`.

`server.start_awareness_sweep(every=5)` starts the one task that removes old awareness states.
`await server.stop_awareness_sweep()` stops it. You can also call `await server.sweep_awareness()`
from your own timer.

## Notifications

`await server.notify(user_id, verb=..., actor=..., target=...)` stores a notification and sends it
to the per-user room. `mark_read`, `archive` and `mark_all_read` change the times and send the
changes.

`handle_notifications(server, method, path, query, authorization)` serves the endpoints with no
web framework. It gives the status and the JSON:API body:

- `GET /?filter=unread|all|archived&before=<next>&limit=<n>`: a page of notifications, the newest
  first, with `meta.next` and `meta.unread`.
- `POST /read-all`: marks each unread notification as read.

`NotificationsApp(server)` is the same endpoints as an ASGI app. `server` can also be a function
that gives the server.

## Socket.IO

```python
import socketio

from dovetail_sync.socketio import attach

sio = socketio.AsyncServer(async_mode="asgi", max_http_buffer_size=3 * 1024 * 1024)
detach = attach(server, sio)  # namespace "/dovetail", event "dovetail"
app = socketio.ASGIApp(sio)
```

Each frame is one event `dovetail` with one string argument. Before the server closes a socket,
it sends the event `dovetail:close` with `{"code": ..., "reason": ...}`. Then it disconnects the
socket. A frame that is not a string gets `invalid-message`.

Socket.IO encodes each argument as JSON, so each `"` and `\` of a frame takes two bytes. `attach`
refuses a server whose `max_http_buffer_size` is less than `2 × max_message_bytes + 4096`
(2,101,248 bytes with the default limits). The error gives the value to set. `await detach()`
removes the handlers and closes each session with 1001.

## The rules of `parse`

`parse` never raises. It checks the UTF-8 size before it parses the JSON, and the nesting of the
text before `json.loads`. It refuses text that is not valid UTF-8, `NaN` and `Infinity`, and a
number that is not finite. It counts the length of a name in UTF-16 units and checks the range of
each field of a date-time, as `parseMessage` does. A `bool` is not an integer.

## Tests

Run the tests at the root of the repo. The script needs uv, and uv installs the Python of
`.python-version`.

```bash
pnpm test:python
```

The script keeps the virtual environment in `tmp/python/dovetail-sync/`. Prettier does not read
that folder. If you run `uv run pytest` in this folder, uv writes `.venv/` here. Remove it before
`pnpm format:check`.
