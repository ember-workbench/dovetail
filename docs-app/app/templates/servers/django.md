# Django

Two Python packages give Dovetail to Python apps:

- `dovetail-sync`: the protocol, rooms, the store feed, the doc relay, awareness and
  notifications, on asyncio. It imports no web framework.
- `dovetail-django`: a Channels consumer, model decorators, notifications, the auth hooks and
  Socket.IO. It passes the [conformance suite](conformance.md) over WebSocket and over Socket.IO.

The packages need Python 3.11 or later, Django 4.2 or later and Channels 4.2 or later.

## Install

```bash
pip install dovetail-django
python manage.py migrate
```

For Socket.IO, install `"dovetail-django[socketio]"`. `migrate` makes the notification table and
the two tables of the documents.

## Configure the settings

```python
# settings.py
INSTALLED_APPS = [..., "channels", "dovetail_django"]
ASGI_APPLICATION = "mysite.asgi.application"
CHANNEL_LAYERS = {
    "default": {
        "BACKEND": "channels_redis.core.RedisChannelLayer",
        "CONFIG": {"hosts": ["redis://127.0.0.1:6379/0"], "capacity": 1000},
    }
}
CACHES = {
    "default": {
        "BACKEND": "django.core.cache.backends.redis.RedisCache",
        "LOCATION": "redis://127.0.0.1:6379/1",
    }
}
DOVETAIL = {
    "AUTHENTICATE": "myapp.dovetail.authenticate",
    "AUTHORIZE": "myapp.dovetail.authorize",
    "HANDLE_WRITE": "myapp.dovetail.handle_write",
    "ON_ERROR": "myapp.dovetail.on_error",
    "ON_WARNING": "myapp.dovetail.on_warning",
}
```

- A value of `DOVETAIL` is the object, or the dotted path of the object.
- The keys are the options of the server, in capitals: `AUTHENTICATE`, `AUTHORIZE`,
  `HANDLE_WRITE`, `DOCS`, `MERGE_UPDATES`, `NOTIFICATIONS`, `LIMITS`, `AWARENESS_TIMEOUT`,
  `FANOUT`, `FEED_LOG`, `ON_ERROR`, `ON_SESSION_END`, `ALLOW_ANONYMOUS`, `VALIDATE_UPDATE`,
  `AUTHORIZE_AWARENESS` and `ON_WARNING`.
- `CHANNEL_LAYER` and `CACHE` give the alias of the channel layer and of the cache. The default
  of each one is `"default"`.
- An unknown key stops the server with `ImproperlyConfigured`, so a typo does not stay hidden.

## Write the hooks

```python
# myapp/dovetail.py
import hashlib
import hmac
import logging

from myapp.models import User
from myapp.writes import apply_write

log = logging.getLogger("dovetail")


def authenticate(token):
    # The token is "<user id>.<secret>". The table keeps only the SHA-256 digest of the secret.
    user_id, _, secret = token.partition(".")
    if not user_id.isdigit() or not secret:
        return None  # Never give a blank token to a query.
    user = User.objects.filter(pk=user_id).first()
    digest = hashlib.sha256(secret.encode()).hexdigest()
    if user and user.dovetail_token_digest and hmac.compare_digest(user.dovetail_token_digest, digest):
        return user
    return None


def authorize(user, room, action):
    return user.can(action, room) is True  # The action is "join" or "write".


def handle_write(write):  # write: user, session, id, room, op
    return apply_write(write)  # {"ok": True, "document": ...} or {"ok": False, "status": 422, ...}


def on_error(error):
    log.error("dovetail hook error", exc_info=error)


def on_warning(message):
    log.warning(message)
```

The hooks work as the hooks of the [Node server](node-server.md). Django notes:

- A hook can be a plain function or an `async def` function. The server runs a plain one through
  `sync_to_async`, so it can use the ORM.
- `AUTHORIZE` allows only when it returns `True`. Without it, a server with `AUTHENTICATE` warns
  at the start through `ON_WARNING`.
- The server refuses a missing or blank token before it calls `AUTHENTICATE`, unless
  `"ALLOW_ANONYMOUS": True`. Keep the check in the hook too. `User.objects.filter(token=None)`
  finds each user with no token.
- The write dict of `HANDLE_WRITE` has the write `id`. Skip a resend with the same id.
- `ON_SESSION_END` gets a dict with `id`, `user` and `rooms` one time, when the connection closes.
- The server gives the id of a user from `user.id`, or from `user["id"]` for a dict.

Read [Security](security.md) before you go to production.

## Route the consumer

`DovetailConsumer` is an `AsyncWebsocketConsumer`. Each text frame is one protocol frame:

```python
# mysite/asgi.py
import os

from django.core.asgi import get_asgi_application

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "mysite.settings")
http = get_asgi_application()

from channels.routing import ProtocolTypeRouter, URLRouter
from channels.security.websocket import AllowedHostsOriginValidator
from django.urls import path

from dovetail_django.consumer import DovetailConsumer

application = ProtocolTypeRouter(
    {
        "http": http,
        "websocket": AllowedHostsOriginValidator(
            URLRouter([path("ws/dovetail/", DovetailConsumer.as_asgi())])
        ),
    }
)
```

The client uses `@dovetail-ts/transport-ws`:

```ts
import { WebSocketTransport } from '@dovetail-ts/transport-ws'

const transport = () => new WebSocketTransport({ url: 'wss://example.com/ws/dovetail/' })
```

The token goes in the `hello` frame, not in a cookie. So the consumer needs no
`AuthMiddlewareStack`. Run the app with an ASGI server, for example Daphne or Uvicorn.

## Socket.IO

```python
# mysite/asgi.py, with dovetail-django[socketio], after the ProtocolTypeRouter above
from dovetail_django.socketio import application as with_socketio

application = with_socketio(application)
```

- `with_socketio(app)` puts a python-socketio ASGI app around your app. It serves Socket.IO at
  `/socket.io/`, on the namespace `/dovetail`. Other requests go to your app.
- It uses the same server, fanout and stores as the consumer. The members of a room get each
  relay on both transports.
- It sets `max_http_buffer_size` to the size of the largest frame. The other keyword arguments go
  to `socketio.AsyncServer`, for example `cors_allowed_origins`.
- To use your own `socketio.AsyncServer`, call `dovetail_django.socketio.attach(sio)`. It refuses a
  server with a smaller `max_http_buffer_size`, and the error gives the value to set.
- Long polling needs sticky sessions behind a load balancer. With no sticky sessions, give the
  client `transports: ['websocket']`.

The client uses `@dovetail-ts/transport-socketio`:

```ts
import { SocketIoTransport } from '@dovetail-ts/transport-socketio'

const transport = () => new SocketIoTransport({ url: 'https://example.com' })
```

## @broadcasts

`@broadcasts` sends a model to the store feed after each commit, and a delete after a delete:

```python
from django.db import models

from dovetail_django.decorators import broadcasts


@broadcasts(to=lambda note: f"note:{note.pk}", attributes=["title", "body", "updated_at"])
class Note(models.Model):
    title = models.CharField(max_length=200)
    body = models.TextField()
    updated_at = models.DateTimeField(auto_now=True)
```

- `to` is a room, a list of rooms, or a function of the instance that gives them.
- `type` is the JSON:API type. The default is the class name in kebab case: `BlogPost` gives
  `blog-post`.
- `attributes` is the allowlist of the fields to send, with camelCase keys in the document.
- `document` is a function of the instance that makes the document.
- Give `attributes` or `document`. There is no default of "each field", so a secret field never
  goes to the feed by mistake.
- The decorator sends in `transaction.on_commit`. A transaction that rolls back sends nothing.
- A queryset `update()` or `bulk_create()` sends no model signal, so it sends no feed. Call
  `dovetail_django.publish` after it.

## @notifies

`@notifies` notifies users after the commit of a new instance:

```python
from dovetail_django.decorators import notifies


@notifies(to="recipient", verb="commented", actor="author", target="note")
class Comment(models.Model): ...
```

- `to` gives a user or a list of users (instances or ids).
- `actor` and `target` give an instance or a JSON:API identifier. `target` is the instance by
  default.
- Each option is a function of the instance, the name of an attribute or a method, or a value.
- `on` is `"create"` (the default), `"update"` or a list of them.

To notify, publish or remove from other code:

```python
import dovetail_django

dovetail_django.notify(user, verb="mentioned", actor=author, target=note)
dovetail_django.publish("note:1", {"data": {"type": "note", "id": "1", "attributes": {"title": "Plan"}}})
dovetail_django.remove("note:1", {"type": "note", "id": "2"})
```

Sync code (a view, a signal, a task) calls `notify`, `publish` and `remove`. Async code calls
`anotify`, `apublish` and `aremove`.

## The notification URLs

```python
# mysite/urls.py
from django.urls import include, path

urlpatterns = [
    path("dovetail/", include("dovetail_django.urls")),
]
```

The URLs are `GET dovetail/notifications` (a page of notifications) and
`POST dovetail/notifications/read-all`. With this include, give the inbox `url: '/dovetail'`. The
views read the bearer token, not a cookie, so they need no CSRF token.

## More than one process

- A relay goes through the channel layer (`ChannelLayerFanout`). Each member of the room gets it,
  in each process, on both transports.
- The group of a room is `dovetail.` and 40 hex characters of the SHA-256 of the room. A room
  name is not a valid group name.
- A channel layer can lose a message (a full channel) and can change the order of two messages.
  Each relay has a number in its stream, the relays of one room from one process. A session keeps
  a relay that comes early, until the relays before it come.
- When a missing relay does not come in 2 s, or more than 256 relays wait, the session closes
  with 1013. The client connects again and joins with `since`.
- Set `capacity` of the channel layer above the default 100. A burst over the capacity makes
  clients connect again.
- The `ack` of a join goes out when the channel is in the group of the room. Thus a new member
  gets each relay after the join.
- Each process runs one sweep each 5 s. It removes the old awareness states, and adds each
  membership again, because a channel layer ends a membership after one day.

## The stores

- The feed cursors come from the Django cache (`CacheFeedLog`). The cache must have an `incr` that
  is atomic between processes: Redis or Memcached. With another cache, the server warns at the
  start.
- When the cache does not have each op after the `since` of a join, the `ack` has `reset: true`.
  Read [The store feed](../features/store-feed.md).
- The notifications (`ModelNotificationStore`) and the doc updates (`ModelDocPersistence`) are in
  the database. A `select_for_update` of the row of a document puts two appends in order.
- The awareness states are in the memory of each process.
- `dovetail_sync.stores` has memory stores. They are for development and tests only.

## The known limits

- The packages have no socket limits (connections, frame rate). The ASGI server owns the sockets:
  set the limits there, or in a proxy.
- A session closes with 1013 `too slow` when more than 8 MiB of frames wait for its client.
- Use one server in each event loop. `dovetail_django.server()` gives the server of the process.

## Python without Django

The `dovetail-sync` package has the same server for any asyncio app:

```python
from dovetail_sync import Server

server = Server(
    authenticate=authenticate,                  # never called with a blank token
    authorize=lambda user, room, action: True,  # only True allows
    handle_write=lambda write: {"ok": True},    # write: user, session, id, room, op
)

session = server.connect(sink)  # sink: async send_text(text), async close(code, reason)
await session.receive(frame)    # each frame from the wire
await session.closed()          # when the wire closes

await server.publish("note:1", {"data": {"type": "note", "id": "1"}})
```

`NotificationsApp` is the ASGI app of the notification URLs. Call
`server.start_awareness_sweep(5)` to remove the old awareness states. `dovetail_sync.socketio`
serves a python-socketio `AsyncServer`.
