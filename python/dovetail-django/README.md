# dovetail-django

The Django app of [Dovetail](https://ember-workbench.dev/dovetail/): a Channels consumer, model
broadcast, notifications, the auth hooks and Socket.IO. Not released yet. It passes
`@dovetail-ts/conformance` over WebSocket and over Socket.IO, with Daphne.

It needs Python 3.11 or later, Django 4.2 or later and Channels 4.2 or later. It uses
`dovetail-sync`, the core of Dovetail for Python.

```bash
pip install dovetail-django             # or "dovetail-django[socketio]" for Socket.IO
python manage.py migrate                # the notifications table and the document tables
```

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
CACHES = {"default": {"BACKEND": "django.core.cache.backends.redis.RedisCache", "LOCATION": "redis://127.0.0.1:6379/1"}}
DOVETAIL = {
    "AUTHENTICATE": "myapp.dovetail.authenticate",  # authenticate(token) -> user or None
    "AUTHORIZE": "myapp.dovetail.authorize",        # authorize(user, room, action) -> bool
    "HANDLE_WRITE": "myapp.dovetail.handle_write",  # handle_write(write) -> result
}

# asgi.py
from channels.routing import ProtocolTypeRouter, URLRouter
from django.core.asgi import get_asgi_application
from django.urls import path

http = get_asgi_application()

from dovetail_django.consumer import DovetailConsumer
from dovetail_django.socketio import application as with_socketio

application = with_socketio(ProtocolTypeRouter({
    "http": http,
    "websocket": URLRouter([path("ws/dovetail/", DovetailConsumer.as_asgi())]),
}))

# urls.py
path("dovetail/", include("dovetail_django.urls")),  # GET notifications, POST notifications/read-all

# models.py
from dovetail_django.decorators import broadcasts, notifies

@broadcasts(to=lambda note: f"note:{note.pk}", attributes=["title", "body", "updated_at"])
class Note(models.Model): ...

@notifies(to="recipient", verb="commented", actor="author", target="note")
class Comment(models.Model): ...

# a view
dovetail_django.notify(user, verb="mentioned", actor=author, target=note)
```

A value of `DOVETAIL` is the object, or the dotted path of the object. A hook can be a plain
function or an `async def` function. The server runs a plain one through `sync_to_async`, so it
can use the ORM. Sync code calls `notify`, `publish` and `remove`. Async code calls `anotify`,
`apublish` and `aremove`.

Never give a missing or blank token to a database query: `User.objects.filter(token=None)`
finds each user with no token. The server refuses a missing or blank token before it calls
`AUTHENTICATE`, unless `"ALLOW_ANONYMOUS": True`. Keep the check in the hook too.

`@broadcasts` needs `attributes=` (an allowlist) or `document=`. It never sends each field of
the model.

The client uses `@dovetail-ts/transport-ws` (the consumer) or
`@dovetail-ts/transport-socketio` (Socket.IO). With the URLs above, give the inbox of
`@dovetail-ts/notifications` the option `url: '/dovetail'`.

- A relay goes through the channel layer (`ChannelLayerFanout`), so each member gets it, in
  each process, on both transports. The group of a room is `dovetail.` and 40 hex characters
  of the SHA-256 of the room.
- A channel layer can lose a message (a full channel) and can change the order of two
  messages. Each relay has a number in its stream (the relays of one room from one process). A
  session keeps a relay that comes early, until the relays before it come. When a missing relay
  does not come in 2 s, or more than 256 relays wait, the session closes with 1013. The client
  connects again and joins with `since`. Set `capacity` of the channel layer above the default 100.
- The `ack` of a join goes out when the channel is in the group of the room. Thus a new member
  gets each relay after the join.
- The feed cursors come from the Django cache (`CacheFeedLog`). The cache must have an `incr`
  that is atomic between processes: Redis or Memcached. With another cache, the server writes a
  warning when it starts.
- When the cache does not have each op after the `since` of a join (an entry expired, the
  cursor is older than the history, or the cache was cleared), the `ack` has `reset: true` and
  the client loads the room again.
- The notifications (`ModelNotificationStore`) and the doc updates (`ModelDocPersistence`) are
  in the database. A `select_for_update` of the row of a document puts two appends in order.
- Each process runs one sweep each 5 s: it removes the old awareness states, and adds each
  membership again (a channel layer ends a membership after one day).
- A queryset `update()` or `bulk_create()` sends no model signal, so it sends no feed.
- The awareness states are in the memory of each process.
