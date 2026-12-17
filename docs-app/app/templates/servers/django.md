# Django

Two Python packages give Dovetail to Python apps:

- `dovetail-sync`: the protocol, rooms, the store feed, the doc relay, awareness and
  notifications, as one ASGI app. It has no dependency on a framework.
- `dovetail-django`: the settings for the hooks, the ASGI app for a Django project, model
  decorators, and stores on the ORM, the cache and the channel layer.

A Django project passes the [conformance suite](conformance.md) over WebSocket, over SSE and over
Socket.IO.

## Install

```bash
pip install dovetail-django
```

Add the app, and run the migration of the `dovetail_notifications` table:

```python
# settings.py
INSTALLED_APPS = [
    # ...
    "dovetail_django",
]
```

```bash
python manage.py migrate
```

Dovetail needs an ASGI server, as Uvicorn, Daphne or Hypercorn. For a project that stays on a
WSGI server, read [A project on a WSGI server](#a-project-on-a-wsgi-server). Wrap the ASGI app of the project:

```python
# asgi.py
import os

from django.core.asgi import get_asgi_application

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "notes.settings")
django_app = get_asgi_application()

from dovetail_django.asgi import application as dovetail  # noqa: E402

application = dovetail(django_app)
```

```bash
uvicorn notes.asgi:application
```

Dovetail serves the paths under `/dovetail`. Each other path goes to the app that you give. That
app can be the router of Django Channels.

## Configure the hooks

```python
# settings.py
DOVETAIL = {
    "AUTHENTICATE": "notes.live.authenticate",
    "AUTHORIZE": "notes.live.authorize",
    "HANDLE_WRITE": "notes.live.handle_write",
}
```

```python
# notes/live.py
import hashlib
import hmac

from django.contrib.auth import get_user_model


def authenticate(token):
    # The token is "<user id>.<secret>". The table keeps only the SHA-256 digest of the secret.
    id, _, secret = token.partition(".")
    if not id.isdigit() or not secret:
        return None
    user = get_user_model().objects.filter(pk=id).first()
    digest = hashlib.sha256(secret.encode()).hexdigest()
    if user and user.dovetail_token_digest and hmac.compare_digest(user.dovetail_token_digest, digest):
        return user
    return None


def authorize(user, room, action):
    # Only True allows. A doc edit needs "write".
    return user.is_staff or room == f"user:{user.pk}"


def handle_write(write):
    # write: user, session, id, room, op
    return {"ok": True}
```

Each hook is a function, or the dotted path of a function.

- A sync hook runs in a thread, so it can use the ORM. The sync hooks run one at a time.
- An `async def` hook runs in the event loop. Use the async ORM there (`aget`, `afirst`).

| Setting               | What it is                                                                         |
| --------------------- | ---------------------------------------------------------------------------------- |
| `AUTHENTICATE`        | `(token)` gives the user, or `None`. The server never calls it with a blank token. |
| `AUTHORIZE`           | `(user, room, action)` allows only when it gives `True`.                           |
| `HANDLE_WRITE`        | `(write)` gives `{"ok": True}` or a reject. Skip a resend with the same `id`.      |
| `AUTHORIZE_AWARENESS` | `(user, room, state)` gives the awareness state to relay, or `False`.              |
| `VALIDATE_UPDATE`     | `(update, context)` gets the bytes of each doc update. `False` refuses it.         |
| `MERGE_UPDATES`       | `(updates)` merges the stored updates of a doc.                                    |
| `ON_SESSION_END`      | `(info)` gets `id`, `user` and `rooms` one time, when a connection ends.           |
| `ON_ERROR`            | `(error)` gets each exception of a hook.                                           |
| `ON_WARNING`          | `(text)` gets each warning of the start. The default is `warnings.warn`.           |
| `ALLOW_ANONYMOUS`     | `True` calls `AUTHENTICATE` with `None` for a connection with no token.            |
| `LIMITS`              | The limits of the server and of the endpoints, as `{"max_rooms": 20}`.             |
| `AWARENESS_TIMEOUT`   | The seconds that an awareness state lives with no update. The default is 30.       |
| `NOTIFICATIONS`       | The notification store. The default keeps them in the database.                    |
| `FEED_LOG`            | The log of the store feed. The default is in the memory of the process.            |
| `DOCS`                | The store of the doc updates. The default is in the memory of the process.         |
| `FANOUT`              | The members of each room. The default is in the memory of the process.             |
| `CHANNEL_LAYER`       | The alias of a channel layer, for more than one process.                           |
| `CACHE`               | The alias of the cache of the feed log. The default is `default`.                  |
| `PATH`                | The path of the routes. The default is `/dovetail`.                                |
| `SOCKETIO`            | `False` for no Socket.IO endpoint, or options of `socketio.AsyncServer`.           |

The hooks work as the hooks of the [Node server](node-server.md). Without `AUTHORIZE`, a server
with `AUTHENTICATE` warns at the start. A key that Dovetail does not know stops the start.

Never give a blank token to a database query. Read [Security](security.md) before you go to
production.

## Pick a transport

A Django project speaks three transports. The members of a room get each broadcast, whatever
their transport.

| Transport | Package                           | URL                   |
| --------- | --------------------------------- | --------------------- |
| WebSocket | `@dovetail-ts/transport-ws`       | `/dovetail/ws`        |
| SSE       | `@dovetail-ts/transport-sse`      | `/dovetail/sse`       |
| Socket.IO | `@dovetail-ts/transport-socketio` | `/dovetail/socket.io` |

```ts
import { WebSocketTransport } from '@dovetail-ts/transport-ws'

const transport = () => new WebSocketTransport({ url: 'wss://example.com/dovetail/ws' })
```

The routes are the routes of the [Node server](node-server.md):

| Route                          | What it does                                                     |
| ------------------------------ | ---------------------------------------------------------------- |
| `GET /ws`                      | The WebSocket endpoint.                                          |
| `GET /sse`                     | The SSE stream. Its first event is `open` with `{ connection }`. |
| `POST /sse`                    | One client frame, with the `Dovetail-Connection` header.         |
| `/socket.io`                   | The Socket.IO endpoint, on `python-socketio`.                    |
| `GET /notifications`           | A page of the notifications of the user.                         |
| `POST /notifications/read-all` | Marks each unread notification as read.                          |

- The frames of one connection run in order.
- The WebSocket and SSE endpoints do not check the `Origin` header. Authenticate with the token
  of the `hello` frame, not with a cookie.
- Socket.IO allows only the origin of the page by default. For another origin, set
  `"SOCKETIO": {"cors_allowed_origins": ["https://app.example.com"]}`.

`LIMITS` takes four limits for the endpoints, next to the limits of the server:

| Limit                | Default | What it limits                                                              |
| -------------------- | ------- | --------------------------------------------------------------------------- |
| `max_connections`    | 10000   | The open connections of one process. Over it: 1013, 503 or a connect error. |
| `max_buffered_bytes` | 4 MiB   | The bytes that wait to go to one client. Over it, the connection ends.      |
| `ping_ms`            | 30000   | The time between two Socket.IO pings. The ASGI server pings each WebSocket. |
| `hello_timeout_ms`   | 10000   | The time for the `hello` of a new connection. Then it closes with 1008.     |

A WebSocket frame over `max_message_bytes` closes the socket with 1009. A POST over it gets 413.

## Send from your code

Three functions send from a view, a task or a command:

```python
import dovetail_django

dovetail_django.publish("note:1", {"data": {"type": "note", "id": "1", "attributes": {"title": "One"}}})
dovetail_django.remove("note:1", {"type": "note", "id": "1"})
dovetail_django.notify(user, verb="mentioned", actor={"type": "user", "id": "2"}, target={"type": "note", "id": "1"})
```

In async code, use `apublish`, `aremove` and `anotify`. The sync functions refuse to run in an
event loop.

## broadcasts

`broadcasts` sends a record to the store feed after each commit, and a delete after the delete
of the record:

```python
import dovetail_django
from django.db import models


@dovetail_django.broadcasts(to=lambda note: f"note:{note.pk}", attributes=["title", "body", "updated_at"])
class Note(models.Model):
    title = models.CharField(max_length=200)
    body = models.TextField()
    updated_at = models.DateTimeField(auto_now=True)
```

- `to` is a room, a list of rooms, the name of an attribute or a method, or a function.
- `type` is the JSON:API type. The default is the class name, as `note` or `blog-post`.
- `attributes` is the allowlist of the attributes to send, with camelCase keys in the document.
- `document` is a function that makes the document.
- Give `attributes` or `document`. There is no default of "each field", so a secret field never
  goes to the feed by mistake.

The decorator listens to `post_save` and `post_delete`. A change that sends no signal sends no
document: `QuerySet.update()`, `bulk_create()` and `bulk_update()`. Call `publish` after them.

## notifies

`notifies` notifies users after the commit of a new record:

```python
@dovetail_django.notifies(to="recipient", verb="commented", actor="author", target="note")
class Comment(models.Model):
    note = models.ForeignKey(Note, on_delete=models.CASCADE)
    author = models.ForeignKey(User, on_delete=models.CASCADE, related_name="+")
    recipient = models.ForeignKey(User, on_delete=models.CASCADE, related_name="+")
```

- `to` gives a user or users (records or ids).
- `actor` and `target` give a record or a JSON:API identifier. `target` is the record by default.
- Each option is the name of an attribute or a method, a function, or a value.

## The notification routes

The app has the notification routes for the inbox, under `/dovetail/notifications`. Give the
inbox `url: '/dovetail'`. `ModelNotificationStore` keeps the notifications in the
`dovetail_notifications` table, so each process sees them.

## More than one process

One process keeps the members of each room in its memory. For more than one process, install
Django Channels and a channel layer that the processes share:

```bash
pip install 'dovetail-django[channels]' channels-redis
```

```python
# settings.py
CHANNEL_LAYERS = {
    "default": {
        "BACKEND": "channels_redis.core.RedisChannelLayer",
        "CONFIG": {
            "hosts": [("127.0.0.1", 6379)],
            "channel_capacity": {"dovetail*": 10000},
        },
    }
}
CACHES = {"default": {"BACKEND": "django.core.cache.backends.redis.RedisCache", "LOCATION": "redis://127.0.0.1:6379"}}
DOVETAIL = {
    # ...
    "CHANNEL_LAYER": "default",
}
```

With `CHANNEL_LAYER`:

- A broadcast goes through the channel layer, so each process gets it (`ChannelLayerFanout`).
- The feed cursors come from the cache (`CacheFeedLog`). The cache must be one that the processes
  share, with an atomic `incr`. Redis and Memcached have it.
- Each `POST /sse` goes through the channel layer to the process of its stream. The POST gets
  202, also for an unknown stream. A POST with another `Authorization` header ends the stream.
  The layer carries the SHA-256 of the header, and never the header.
- `publish`, `remove` and `notify` work in each process, as a WSGI process or a task worker.

Set the capacity. Each process listens to one channel for all its rooms, and a channel layer
drops the messages above the capacity of a channel. The default capacity is 100. Dovetail warns at
the start when the capacity is below 1000.

A HTTP long-polling session of Socket.IO must go to one process. Use sticky sessions, or set
`transports: ['websocket']` in the options of `SocketIoTransport`.

## A project on a WSGI server

A project on a WSGI server, as Gunicorn, cannot hold a connection. Run the
[relay of `dovetail-fastapi`](fastapi.md#a-relay-next-to-another-app) next to it. The relay
holds each connection. The project keeps the hooks, the models and the rules, and it does not
change its server.

<figure class="relay-diagram">
<svg viewBox="0 0 680 320" role="img" aria-labelledby="relay-diagram-title relay-diagram-desc" xmlns="http://www.w3.org/2000/svg" font-family="inherit" font-size="13">
<title id="relay-diagram-title">A relay next to a Django project on a WSGI server</title>
<desc id="relay-diagram-desc">The browser gets a signed token from the Django project with HTTP. It connects to the relay with that token. The relay asks the project to authorize each join and to save each write. The project sends each publish and each notification to the relay.</desc>
<defs><marker id="relay-diagram-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M1 1L9 5L1 9z" style="fill: var(--g-muted)"/></marker></defs>
<g style="fill: var(--g-surface); stroke: var(--g-border)">
<rect x="40" y="40" width="150" height="240" rx="8"/>
<rect x="430" y="216" width="210" height="64" rx="8"/>
</g>
<rect x="430" y="40" width="210" height="64" rx="8" style="fill: var(--g-accent-soft); stroke: var(--g-accent)"/>
<g text-anchor="middle" font-weight="600" style="fill: var(--g-fg)">
<text x="115" y="156">Browser</text>
<text x="535" y="68">Relay</text>
<text x="535" y="244">Django project</text>
</g>
<g text-anchor="middle" font-size="12" style="fill: var(--g-muted)">
<text x="115" y="174">Ember app</text>
<text x="535" y="86">dovetail-fastapi on Uvicorn</text>
<text x="535" y="262">dovetail-django on Gunicorn</text>
<text x="310" y="62">2. WebSocket, SSE or Socket.IO</text>
<text x="310" y="90">with the token</text>
<text x="310" y="238">1. HTTP, as before</text>
<text x="310" y="266">gives a signed token</text>
</g>
<g font-size="12" style="fill: var(--g-muted)">
<text x="462" y="156">3. authorize,</text>
<text x="462" y="172">write</text>
<text x="608" y="156" text-anchor="end">4. publish,</text>
<text x="608" y="172" text-anchor="end">notify</text>
</g>
<g fill="none" stroke-width="1.5" style="stroke: var(--g-muted)" marker-end="url(#relay-diagram-arrow)">
<path d="M190 72H428"/>
<path d="M190 248H428"/>
<path d="M450 104V214"/>
<path d="M620 216V106"/>
</g>
</svg>
<figcaption>The relay holds each connection. The project keeps the hooks and the data.</figcaption>
</figure>

Name the relay in the settings, and add the hook routes:

```python
# settings.py
DOVETAIL = {
    "AUTHORIZE": "notes.live.authorize",
    "HANDLE_WRITE": "notes.live.handle_write",
    "RELAY": {"URL": "http://relay.internal:8000", "SECRET": os.environ["DOVETAIL_SECRET"]},
}
```

```python
# urls.py
urlpatterns = [
    # ...
    path("dovetail-hooks/", include("dovetail_django.relay")),
]
```

Start the relay with the address of these routes and the same secret:

```bash
pip install 'dovetail-fastapi[relay]'
export DOVETAIL_UPSTREAM=http://app.internal:8000/dovetail-hooks
export DOVETAIL_SECRET=<a long random value>
uvicorn --factory dovetail_fastapi.relay:from_env
```

Give the client a token. The relay checks it with the secret, so a connect makes no request to
the project:

```python
from dovetail_django import relay

token = relay.token_for(request.user, firm_id=request.firm.id)
```

- `token_for` takes a model instance or a dict with an `id`. Each keyword is a claim.
- A hook gets the user as the dict of the token: `{"id": "7", "firm_id": 3}`. Load the record
  in the hook when the rule needs it.
- The client can read the token, so put no secret in a claim.
- Without an `AUTHORIZE` hook, the hook route refuses each join and each write.

With the `RELAY` setting, `publish`, `remove`, `notify` and the model decorators send through
the relay. Your code does not change.

- The hook routes need the header `Authorization: Bearer <secret>`. They refuse each request
  when the `RELAY` setting is absent.
- A sync hook runs in the thread of the request, so it can use the ORM.
- A decorator sends after the commit. When the relay is down, the save is not affected, and
  Django logs the error. A direct call of `publish` raises `RelayError`.
- The `AUTHENTICATE` hook runs only when the relay starts with `authenticate="upstream"`. Use it
  for a token that the project must check, as a session key.
  The hook gives a model instance, a dict that is JSON, or `None` to refuse. The relay gets the
  id of an instance.
- The relay keeps the notifications in its memory. The `dovetail_notifications` table is not
  used in this mode.

Read [the limits of a relay](fastapi.md#the-limits-of-a-relay) before production.

## The known limits

- The server has no frame rate limit. Set one in a proxy.
- When the cache does not have each op after the `since` of a join, the `ack` has `reset: true`.
  Read [The store feed](../features/store-feed.md).
- A custom feed log has `append(room, ops)`, `cursor(room)` and `since(room, seq)`. `since` must
  give `None` when it does not have each entry after `seq`. Each method can be a coroutine.
- The memory stores of `dovetail-sync` are for development and tests only.
- The awareness states and the default doc store are in the memory of each process. Give `DOCS`
  a shared store when you run more than one process.
- The process runs one sweep of the old awareness states each 5 s.
- A channel layer delivers a message one time at most. A member that loses a frame gets it after
  its next connect, from the store feed.

## ASGI without Django

`dovetail-sync` has the same server for any ASGI app. For FastAPI and Starlette, read
[FastAPI](fastapi.md). For another ASGI framework:

```bash
pip install 'dovetail-sync[socketio]'
```

```python
from dovetail_sync.asgi import DovetailASGI
from dovetail_sync.server import Server

server = Server(
    authenticate=lambda token: users.get(token),
    authorize=lambda user, room, action: True,
    handle_write=lambda write: {"ok": True},
)
app = DovetailASGI(server, path="/dovetail")
# uvicorn module:app
```

- Each hook can be a function or a coroutine function. A plain function runs in the event loop,
  so it must not block.
- `fallback` is the ASGI app for each other path. `socketio=False` removes the Socket.IO endpoint.
- `await server.publish(room, document)`, `server.remove` and `server.notify` send from your code.
