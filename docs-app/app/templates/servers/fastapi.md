# FastAPI

`dovetail-fastapi` is one middleware. It gives a FastAPI or Starlette app the server of
`dovetail-sync`: the protocol, rooms, the store feed, the doc relay, awareness and notifications.

The package also has a [relay](#a-relay-next-to-another-app): a FastAPI app that holds the
connections for an app on a server that cannot, as a Django project on a WSGI server.

A FastAPI app and a relay pass the [conformance suite](conformance.md) over WebSocket, over SSE
and over Socket.IO.

## Install

```bash
pip install dovetail-fastapi
```

```python
from dovetail_fastapi import DovetailMiddleware
from dovetail_sync.server import Server
from fastapi import FastAPI

server = Server(
    authenticate=lambda token: users.get(token),
    authorize=lambda user, room, action: True,
    handle_write=lambda write: {"ok": True},
)

app = FastAPI()
app.add_middleware(DovetailMiddleware, server=server)
```

```bash
uvicorn module:app
```

Dovetail serves the paths under `/dovetail`. Each other path goes to the routes of the app.

## The hooks

The hooks are arguments of `Server`. They have the names of the
[Django settings](django.md#configure-the-hooks), in lower case.

- Each hook can be a function or a coroutine function.
- A plain function runs in the event loop, so it must not block. Use `async def` for a hook
  that reads a database.
- `authorize` allows only when it gives `True`. Without it, each user can join and write each
  room.

## Send from a route

```python
@app.post("/notes/{id}/publish")
async def publish(id: str):
    await server.publish(f"note:{id}", {"data": {"type": "note", "id": id, "attributes": {"title": "One"}}})
```

`server.remove(room, ref)` and `server.notify(user_id, verb=..., actor=..., target=...)` send
the other two messages.

## The options

| Option     | What it is                                                                         |
| ---------- | ---------------------------------------------------------------------------------- |
| `server`   | The `Server` of `dovetail-sync`.                                                   |
| `path`     | The path of the routes. The default is `/dovetail`.                                |
| `limits`   | The [limits of the endpoints](django.md#pick-a-transport).                         |
| `socketio` | `False` removes the Socket.IO endpoint. A dict gives options to `python-socketio`. |
| `bus`      | Carries the SSE frames between processes.                                          |

The routes and the transports are the same as on the [Django page](django.md#pick-a-transport).

## A relay next to another app

An app on a WSGI server, as a Django project on Gunicorn, cannot hold a connection. Run a relay
next to it. The relay is a FastAPI app that holds each connection. The app keeps the data and
the rules.

| Direction      | What goes                                                               |
| -------------- | ----------------------------------------------------------------------- |
| Client → relay | The Dovetail routes under `/dovetail`. Only this path is public.        |
| Relay → app    | `authorize` and `write`: one request for each decision.                 |
| App → relay    | `publish`, `remove` and `notify`, to the private routes under `/relay`. |

Each request between the relay and the app has the header `Authorization: Bearer <secret>`.

### Start the relay

```bash
pip install 'dovetail-fastapi[relay]'
```

```bash
export DOVETAIL_UPSTREAM=http://app.internal:8000/dovetail-hooks
export DOVETAIL_SECRET=<a long random value>
uvicorn --factory dovetail_fastapi.relay:from_env
```

Or make the app in code, to give it options:

```python
from dovetail_fastapi.relay import create_relay

app = create_relay(upstream="http://app.internal:8000/dovetail-hooks", secret=SECRET)
```

Make the proxy send only `/dovetail` to the relay from the public network. `GET /healthz` gives
200 for a health check.

### Give the client a token

The app signs a token for the user, and the client gives it in `getToken()`. The relay checks
the token with the secret, so a connect makes no request to the app.

```python
from dovetail_sync.relay import sign_token

token = sign_token({"id": str(user.pk), "name": user.get_full_name()}, settings.DOVETAIL_SECRET)
```

- The user is a dict with an `id`. The hooks of the app get this dict.
- The client can read the token, so put no secret in the user.
- A token ends after one hour. `ttl=` changes that time, in seconds.

### Add the hook routes to the app

The relay sends two requests to the app. A Django project needs these views:

```python
# notes/dovetail_hooks.py
import hmac
import json

from django.conf import settings
from django.http import JsonResponse
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_POST


def hook(view):
    """A hook route: a POST with the secret of the relay."""

    @csrf_exempt
    @require_POST
    def checked(request):
        expected = f"Bearer {settings.DOVETAIL_SECRET}".encode()
        if not hmac.compare_digest(request.headers.get("Authorization", "").encode(), expected):
            return JsonResponse({}, status=401)
        return JsonResponse(view(json.loads(request.body)))

    return checked


@hook
def authorize(body):
    # body: user, room, action. Only {"allow": True} allows.
    return {"allow": body["room"] == f"user:{body['user']['id']}"}


@hook
def write(body):
    # body: user, session, id, room, op. Skip a resend with the same id.
    return {"ok": True}
```

```python
# urls.py
urlpatterns = [
    path("dovetail-hooks/authorize", dovetail_hooks.authorize),
    path("dovetail-hooks/write", dovetail_hooks.write),
]
```

| Route                 | Body                            | Answer                                                           |
| --------------------- | ------------------------------- | ---------------------------------------------------------------- |
| `POST …/authorize`    | `{user, room, action}`          | `{"allow": true}` allows. Each other answer refuses.             |
| `POST …/write`        | `{user, session, id, room, op}` | `{"ok": true}`, or `{"ok": false, "status": 422, "errors": []}`. |
| `POST …/authenticate` | `{token}`                       | `{"user": {…}}` or `{"user": null}`.                             |

The relay calls `authenticate` only with `authenticate="upstream"`. Use it when the app must
check each token, as a session key.

### Send from the app

```python
from dovetail_sync.relay import RelayClient

relay = RelayClient("http://relay.internal:8000", settings.DOVETAIL_SECRET)
relay.publish("note:1", {"data": {"type": "note", "id": "1", "attributes": {"title": "One"}}})
relay.remove("note:1", {"type": "note", "id": "1"})
relay.notify(user.pk, verb="mentioned", actor={"type": "user", "id": "2"}, target={"type": "note", "id": "1"})
```

`RelayClient` has no dependency and it blocks, so it is for sync code. It raises `RelayError`
when the relay is down or refuses the message. Send after the transaction commits
(`transaction.on_commit`).

### The options of a relay

| Option          | Default     | What it is                                                                 |
| --------------- | ----------- | -------------------------------------------------------------------------- |
| `upstream`      |             | The address of the hook routes of the app.                                 |
| `secret`        |             | Signs the tokens, and guards the requests in the two directions.           |
| `authenticate`  | `"token"`   | `"token"`, `"upstream"` or a hook.                                         |
| `authorize_ttl` | `30`        | The seconds that the relay keeps an answer of `authorize`. `0` keeps none. |
| `path`          | `/dovetail` | The path of the Dovetail routes.                                           |
| `timeout`       | `5`         | The seconds that the relay waits for the app.                              |
| `endpoints`     |             | The options of the endpoints, as `limits` and `socketio`.                  |

Each other option goes to the `Server`, as `docs`, `notifications` and `feed_log`.

### The limits of a relay

- Run one relay process. The rooms are in the memory of the process, and `dovetail-fastapi` has
  no shared store.
- The documents, the notifications and the feed are in memory, so a restart of the relay
  removes them. A client gets the records again from the app. Give the `Server` a `docs` store
  before you co-edit documents in production.
- A user who loses access keeps it for `authorize_ttl` seconds at most.
- When the app is down, a write gets an error, not a reject. The client keeps the write in its
  queue.
- A person who has the secret can sign a token for each user. Keep it out of the client.

## Without an ASGI server

Dovetail keeps one connection open for each client, so it needs asyncio. A WSGI server, as
Gunicorn with sync workers, cannot serve it. There are three ways.

**Put the WSGI app in the FastAPI app.** [a2wsgi](https://pypi.org/project/a2wsgi/) runs a WSGI
app, as Flask, in an ASGI app. Uvicorn then serves the two in one process:

```python
import asyncio
from contextlib import asynccontextmanager

from a2wsgi import WSGIMiddleware

loop = None


@asynccontextmanager
async def lifespan(app):
    global loop
    loop = asyncio.get_running_loop()
    yield


app = FastAPI(lifespan=lifespan)
app.mount("/", WSGIMiddleware(flask_app))
app.add_middleware(DovetailMiddleware, server=server)
```

The WSGI app runs in a thread. To send from it, give the send to the event loop:

```python
@flask_app.post("/notes/<id>")
def save(id):
    document = {"data": {"type": "note", "id": id, "attributes": {"title": "One"}}}
    asyncio.run_coroutine_threadsafe(server.publish(f"note:{id}", document), loop).result()
    return {"ok": True}
```

**Keep the WSGI server, and run a relay next to it.** Read
[A relay next to another app](#a-relay-next-to-another-app). The app does not change its server.

**Use the server core on another asyncio server.** For aiohttp, Tornado or the `websockets`
library, give each connection to the `Server`. A sink has two methods, and they must not block:

```python
import asyncio

from websockets.asyncio.server import serve


class Sink:
    def __init__(self, socket):
        self.socket = socket
        self.tasks = set()

    def _run(self, work):
        task = asyncio.ensure_future(work)
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)

    def send_text(self, text):
        self._run(self.socket.send(text))

    def close(self, code, reason):
        self._run(self.socket.close(code, reason))


async def handler(socket):
    session = server.connect(Sink(socket))
    try:
        async for text in socket:
            await session.receive(text)
    finally:
        await session.closed()


async def main():
    async with serve(handler, "0.0.0.0", 3000):
        await asyncio.Future()
```

This way has only the WebSocket transport. The SSE routes, the Socket.IO endpoint, the
notification routes and the limits of the endpoints are in `DovetailASGI`.

## The known limits

- The Dovetail routes do not go through the routes, the dependencies or the exception handlers
  of the app. Authenticate in the `authenticate` hook, not with `Depends`.
- A middleware that you add after `DovetailMiddleware` runs before it. Add `CORSMiddleware`
  after it for an SSE client on another origin.
- The memory stores are for development and tests only. For more than one process, give the
  `Server` the stores `docs`, `notifications`, `feed_log` and `fanout`. `dovetail-fastapi` has
  no shared store.
