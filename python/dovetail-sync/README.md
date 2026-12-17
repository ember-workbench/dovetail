# dovetail-sync

The Python server of [Dovetail](https://ember-workbench.dev/dovetail/): real-time and offline
sync for Ember apps. It has the protocol, rooms, the store feed, the doc relay, awareness and
notifications, as one ASGI app. It has no dependency on a framework.

For Django, install [`dovetail-django`](https://pypi.org/project/dovetail-django/). For FastAPI,
install [`dovetail-fastapi`](https://pypi.org/project/dovetail-fastapi/).

## Install

```bash
pip install 'dovetail-sync[socketio]'
```

The `socketio` extra installs `python-socketio` for the Socket.IO endpoint.

## Use

```python
from dovetail_sync.asgi import DovetailASGI
from dovetail_sync.server import Server

server = Server(
    authenticate=lambda token: users.get(token),  # never called with a blank token
    authorize=lambda user, room, action: True,  # only True allows
    handle_write=lambda write: {"ok": True},  # write: user, session, id, room, op
)
app = DovetailASGI(server, path="/dovetail")
```

```bash
uvicorn module:app
```

| Route                          | What it does                                                     |
| ------------------------------ | ---------------------------------------------------------------- |
| `GET /ws`                      | The WebSocket endpoint.                                          |
| `GET /sse`                     | The SSE stream. Its first event is `open` with `{ connection }`. |
| `POST /sse`                    | One client frame, with the `Dovetail-Connection` header.         |
| `/socket.io`                   | The Socket.IO endpoint.                                          |
| `GET /notifications`           | A page of the notifications of the user.                         |
| `POST /notifications/read-all` | Marks each unread notification as read.                          |

The clients are `@dovetail-ts/transport-ws`, `@dovetail-ts/transport-sse` and
`@dovetail-ts/transport-socketio`.

- Each hook can be a function or a coroutine function. A plain function runs in the event loop,
  so it must not block.
- `await server.publish(room, document)`, `server.remove(room, ref)` and
  `server.notify(user_id, verb=..., actor=..., target=...)` send from your code.
- `DovetailASGI(server, fallback=app)` gives each other path to another ASGI app.
  `socketio=False` removes the Socket.IO endpoint. `bus=` carries the SSE frames between
  processes.
- `dovetail_sync.relay` has `sign_token` and `RelayClient`, for an app that sends through a relay
  of `dovetail-fastapi`. It has no dependency.
- The memory stores are for development and tests only. Give `docs`, `notifications`, `feed_log`
  and `fanout` for production with more than one process.

Read the [guide](https://ember-workbench.dev/dovetail/guide/servers/django.md) and the
[security page](https://ember-workbench.dev/dovetail/guide/servers/security.md).

## Develop

From the root of the repo, with `uv` and Node 24:

```bash
sh python/check.sh
```

It runs Ruff and pytest in the Python packages, and then the conformance suite. It keeps the
virtual environments in `node_modules/.cache/dovetail-python/`, because Prettier reads each file
of the repo. To run one command, set the same environment:

```bash
cd python/dovetail-sync
UV_PROJECT_ENVIRONMENT=../../node_modules/.cache/dovetail-python/dovetail-sync/venv uv run pytest
```
