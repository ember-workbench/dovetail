# dovetail-django

[Dovetail](https://ember-workbench.dev/dovetail/) for Django: real-time and offline sync for
Ember apps. A Django project gets the WebSocket, SSE and Socket.IO endpoints, settings for the
hooks, model decorators, and stores on the ORM, the cache and the channel layer.

## Install

```bash
pip install dovetail-django
```

```python
# settings.py
INSTALLED_APPS = [
    # ...
    "dovetail_django",
]
DOVETAIL = {
    "AUTHENTICATE": "notes.live.authenticate",  # (token) gives the user, or None
    "AUTHORIZE": "notes.live.authorize",  # (user, room, action): only True allows
    "HANDLE_WRITE": "notes.live.handle_write",  # (write) gives {"ok": True} or a reject
}
```

```python
# asgi.py
from django.core.asgi import get_asgi_application
from dovetail_django.asgi import application as dovetail

application = dovetail(get_asgi_application())
```

```bash
python manage.py migrate
uvicorn notes.asgi:application
```

The clients connect to `/dovetail/ws` (`@dovetail-ts/transport-ws`), `/dovetail/sse`
(`@dovetail-ts/transport-sse`) or `/dovetail/socket.io` (`@dovetail-ts/transport-socketio`).

## Models

```python
import dovetail_django


@dovetail_django.broadcasts(to=lambda note: f"note:{note.pk}", attributes=["title", "body"])
class Note(models.Model): ...


@dovetail_django.notifies(to="recipient", verb="commented", actor="author", target="note")
class Comment(models.Model): ...
```

`dovetail_django.publish`, `remove` and `notify` send from sync code. `apublish`, `aremove` and
`anotify` send from async code.

## A project on a WSGI server

A project on Gunicorn cannot hold a connection. Run the relay of
[`dovetail-fastapi`](https://pypi.org/project/dovetail-fastapi/) next to it:

```python
# settings.py
DOVETAIL = {
    "AUTHORIZE": "notes.live.authorize",
    "HANDLE_WRITE": "notes.live.handle_write",
    "RELAY": {"URL": "http://relay.internal:8000", "SECRET": os.environ["DOVETAIL_SECRET"]},
}

# urls.py
urlpatterns = [path("dovetail-hooks/", include("dovetail_django.relay"))]
```

`publish`, `remove`, `notify`, the model decorators and the modules (`jobs`, `audit`, `locks`,
`comments`, `ai`, `webhooks`, `tiles` and `support`) then send through the relay.
`dovetail_django.relay.token_for(user)` signs the token of the client. The hooks get the user as
the dict of the token, and so does `IS_AGENT` of the support chat.

A module keeps its data before it sends. When the relay is down, the work of the module goes on,
and the error goes to the log `dovetail_django`. The relay sends no snapshot: a member that joins
gets only the changes after the join. The HTTP endpoints of the modules, as `POST
/dovetail/comments`, are in the ASGI app only, so a WSGI project calls the functions of the
modules in its own views.

## More than one process

Install `dovetail-django[channels]` and a shared channel layer, and set
`DOVETAIL["CHANNEL_LAYER"] = "default"`. The broadcasts go through the channel layer, and the
feed cursors come from the cache. Set `channel_capacity` to 1000 or more for the channels
`dovetail*`.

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
cd python/dovetail-django
UV_PROJECT_ENVIRONMENT=../../node_modules/.cache/dovetail-python/dovetail-django/venv uv run pytest
```
