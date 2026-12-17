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

<figure class="relay-diagram">
<svg viewBox="0 0 680 610" role="img" aria-labelledby="relay-flow-title relay-flow-desc" xmlns="http://www.w3.org/2000/svg" font-family="inherit" font-size="13">
<title id="relay-flow-title">How a request goes through the relay</title>
<desc id="relay-flow-desc">1. The browser loads a page from the app, and gets a signed token. 2. It connects to the relay with the token. The relay checks the token with the secret, with no request to the app. 3. To join a room, the relay sends POST /authorize to the app, and keeps the answer for 30 seconds. 4. For a write, the relay sends POST /write to the app, and gives the browser an ack or a reject. 5. After a commit, the app sends POST /relay/publish, and the relay pushes the record to each client in the room. The requests between the relay and the app are on the private network, with the secret in the Authorization header.</desc>
<defs><marker id="relay-flow-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M1 1L9 5L1 9z" style="fill: var(--g-muted)"/></marker></defs>
<rect x="248" y="6" width="422" height="598" rx="10" style="fill: var(--g-accent-soft); stroke: var(--g-accent); stroke-dasharray: 4 4; opacity: 0.55"/>
<text x="459" y="24" text-anchor="middle" font-size="11" style="fill: var(--g-muted)">Private network · Authorization: Bearer &lt;secret&gt;</text>
<text x="100" y="24" text-anchor="middle" font-size="11" style="fill: var(--g-muted)">Public: /dovetail only</text>
<rect x="20" y="36" width="160" height="50" rx="8" style="fill: var(--g-surface); stroke: var(--g-border)"/>
<text x="100" y="57" text-anchor="middle" font-weight="600" style="fill: var(--g-fg)">Browser</text>
<text x="100" y="75" text-anchor="middle" font-size="11" style="fill: var(--g-muted)">Ember app</text>
<rect x="260" y="36" width="160" height="50" rx="8" style="fill: var(--g-accent-soft); stroke: var(--g-accent)"/>
<text x="340" y="57" text-anchor="middle" font-weight="600" style="fill: var(--g-fg)">Relay</text>
<text x="340" y="75" text-anchor="middle" font-size="11" style="fill: var(--g-muted)">dovetail-fastapi on Uvicorn</text>
<rect x="500" y="36" width="160" height="50" rx="8" style="fill: var(--g-surface); stroke: var(--g-border)"/>
<text x="580" y="57" text-anchor="middle" font-weight="600" style="fill: var(--g-fg)">App</text>
<text x="580" y="75" text-anchor="middle" font-size="11" style="fill: var(--g-muted)">on a WSGI server</text>
<g style="stroke: var(--g-border)" stroke-width="1.5">
<path d="M100 86V596"/>
<path d="M340 86V596"/>
<path d="M580 86V596"/>
</g>
<text x="350" y="236" font-size="11" font-style="italic" style="fill: var(--g-muted)">checks the token with the secret, no call to the app</text>
<text x="350" y="346" font-size="11" font-style="italic" style="fill: var(--g-muted)">the relay keeps the answer for 30 s</text>
<text x="590" y="530" font-size="11" font-style="italic" style="fill: var(--g-muted)">after commit</text>
<g fill="none" stroke-width="1.5" style="stroke: var(--g-muted)" marker-end="url(#relay-flow-arrow)">
<path d="M104 128H578"/>
<path d="M576 158H102" stroke-dasharray="5 4"/>
<path d="M104 206H338"/>
<path d="M104 266H338"/>
<path d="M344 296H578"/>
<path d="M576 326H342" stroke-dasharray="5 4"/>
<path d="M336 356H102" stroke-dasharray="5 4"/>
<path d="M104 404H338"/>
<path d="M344 434H578"/>
<path d="M576 464H342" stroke-dasharray="5 4"/>
<path d="M336 494H102" stroke-dasharray="5 4"/>
<path d="M576 542H342"/>
<path d="M336 572H102"/>
</g>
<g font-size="12" style="fill: var(--g-fg)">
<text x="112" y="121">1. Load a page, as before</text>
<text x="568" y="151" text-anchor="end">a signed token</text>
<text x="112" y="199">2. Connect to /dovetail with the token</text>
<text x="112" y="259">3. Join note:1</text>
<text x="352" y="289">POST /authorize</text>
<text x="568" y="319" text-anchor="end">{"allow": true}</text>
<text x="328" y="349" text-anchor="end">joined</text>
<text x="112" y="397">4. Write</text>
<text x="352" y="427">POST /write</text>
<text x="568" y="457" text-anchor="end">{"ok": true} or 422</text>
<text x="328" y="487" text-anchor="end">ack or reject</text>
<text x="568" y="535" text-anchor="end">5. POST /relay/publish</text>
<text x="328" y="565" text-anchor="end">push to the room</text>
</g>
</svg>
<figcaption>The browser talks only to the relay. The relay asks the app for each decision, and the app sends each change through the relay.</figcaption>
</figure>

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

`from_env` also reads `DOVETAIL_AUTHENTICATE`, if it is set: `upstream` makes the relay ask the
app to check each token. The default is `token`.

Or make the app in code, to give it options:

```python
from dovetail_fastapi.relay import create_relay

app = create_relay(upstream="http://app.internal:8000/dovetail-hooks", secret=SECRET)
```

Make the proxy send only `/dovetail` to the relay from the public network. `GET /healthz` gives
200 for a health check.

### Run the relay in a container

The image needs only the package and Uvicorn. The start command is the same as above.

```dockerfile
FROM python:3.13-slim
RUN pip install --no-cache-dir 'dovetail-fastapi[relay]' 'uvicorn[standard]'
RUN useradd --system relay
USER relay
EXPOSE 8000
HEALTHCHECK --interval=10s --timeout=3s CMD \
  python -c "from urllib.request import urlopen; urlopen('http://127.0.0.1:8000/healthz')"
CMD ["uvicorn", "--factory", "dovetail_fastapi.relay:from_env", \
     "--host", "0.0.0.0", "--port", "8000"]
```

With Docker Compose, put the relay next to the app. Give the two services the same secret:

```yaml
services:
  app:
    # The app on its WSGI server, with the hook routes.
    environment:
      DOVETAIL_RELAY_URL: http://relay:8000
      DOVETAIL_SECRET: ${DOVETAIL_SECRET}
  relay:
    build: ./relay
    environment:
      DOVETAIL_UPSTREAM: http://app:8000/dovetail-hooks
      DOVETAIL_SECRET: ${DOVETAIL_SECRET}
    ports:
      - '8001:8000'
```

- `DOVETAIL_RELAY_URL` is a name of this example. The app reads it into its own settings.
- Run one container of the relay, with one Uvicorn worker. Its rooms are in memory, so two
  processes do not see the clients of each other.
- A stop of the container closes each connection. The clients connect again.
- Do not put a secret in the image. Give it in the environment when the container starts.
- The proxy in front of the relay must permit the WebSocket upgrade. For SSE, it must not buffer
  the response.

### Give the client a token

The app signs a token for the user, and the client gives it in `getToken()`. The relay checks
the token with the secret, so a connect makes no request to the app.

```python
from dovetail_sync.relay import sign_token

token = sign_token({"id": str(user.pk), "name": user.get_full_name()}, settings.DOVETAIL_SECRET)
```

- The user is a dict with an `id`. The hooks of the app get this dict.
- In a Django project, `dovetail_django.relay.token_for(user)` reads the secret from the settings.
- The client can read the token, so put no secret in the user.
- A token ends after one hour. `ttl=` changes that time, in seconds.

### Add the hook routes to the app

A Django project gets the hook routes, the token and the sends from `dovetail-django`, with
settings only. Read [A project on a WSGI server](django.md#a-project-on-a-wsgi-server).

Each other app adds two routes. The relay sends these requests:

| Route                 | Body                            | Answer                                                           |
| --------------------- | ------------------------------- | ---------------------------------------------------------------- |
| `POST …/authorize`    | `{user, room, action}`          | `{"allow": true}` allows. Each other answer refuses.             |
| `POST …/write`        | `{user, session, id, room, op}` | `{"ok": true}`, or `{"ok": false, "status": 422, "errors": []}`. |
| `POST …/authenticate` | `{token}`                       | `{"user": {…}}` or `{"user": null}`.                             |

An `{"ok": true}` answer can have a `document`: the record as the app saved it, as a JSON:API
document. The relay then sends that document to the room in place of the write, and gives it to
the client in the ack.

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
| `client`        |             | An `httpx2.AsyncClient` for the requests to the app, in place of its own.  |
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
