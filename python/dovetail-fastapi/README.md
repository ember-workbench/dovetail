# dovetail-fastapi

[Dovetail](https://ember-workbench.dev/dovetail/) for FastAPI: real-time and offline sync for
Ember apps. One middleware gives a FastAPI or Starlette app the WebSocket, SSE and Socket.IO
endpoints of [`dovetail-sync`](https://pypi.org/project/dovetail-sync/).

## Install

```bash
pip install dovetail-fastapi
```

```python
from dovetail_fastapi import DovetailMiddleware
from dovetail_sync.server import Server
from fastapi import FastAPI

server = Server(
    authenticate=lambda token: users.get(token),  # never called with a blank token
    authorize=lambda user, room, action: True,  # only True allows
    handle_write=lambda write: {"ok": True},  # write: user, session, id, room, op
)

app = FastAPI()
app.add_middleware(DovetailMiddleware, server=server)
```

```bash
uvicorn module:app
```

The clients connect to `/dovetail/ws` (`@dovetail-ts/transport-ws`), `/dovetail/sse`
(`@dovetail-ts/transport-sse`) or `/dovetail/socket.io` (`@dovetail-ts/transport-socketio`).
Each other path goes to the routes of the app.

- Each hook can be a function or a coroutine function. A plain function runs in the event loop,
  so it must not block.
- `await server.publish(room, document)`, `server.remove(room, ref)` and
  `server.notify(user_id, verb=..., actor=..., target=...)` send from a route.
- `path="/live"` changes the path. `limits`, `bus` and `socketio` go to `DovetailASGI`.
- The Dovetail routes do not go through the routes, the dependencies or the exception handlers
  of the app. A middleware that you add after `DovetailMiddleware` runs before it. Add
  `CORSMiddleware` after it for an SSE client on another origin.
- The memory stores are for development and tests only. Give the `Server` the stores `docs`,
  `notifications`, `feed_log` and `fanout` for production with more than one process.

## A relay next to another app

An app on a WSGI server, as a Django project on Gunicorn, cannot hold a connection. Run a relay
next to it. The relay holds each connection, and the app keeps the data and the rules.

```bash
pip install 'dovetail-fastapi[relay]'
export DOVETAIL_UPSTREAM=http://app.internal:8000/dovetail-hooks
export DOVETAIL_SECRET=<a long random value>
uvicorn --factory dovetail_fastapi.relay:from_env
```

- The client connects to `/dovetail` on the relay, with a token that the app signs
  (`dovetail_sync.relay.sign_token`).
- The relay sends `POST <upstream>/authorize` and `POST <upstream>/write` to the app. A Django
  project gets these routes from `dovetail_django.relay`.
- The app sends with `dovetail_sync.relay.RelayClient`, to the private routes under `/relay`.
- Each request between the two has the header `Authorization: Bearer <secret>`.
- Run one relay process. Its rooms and its stores are in memory.

Read the [guide](https://ember-workbench.dev/dovetail/guide/servers/fastapi.md) and the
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
cd python/dovetail-fastapi
UV_PROJECT_ENVIRONMENT=../../node_modules/.cache/dovetail-python/dovetail-fastapi/venv uv run pytest
```
