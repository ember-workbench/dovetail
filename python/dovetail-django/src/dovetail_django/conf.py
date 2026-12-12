"""The setting `DOVETAIL` of the host: the options of the server.

```python
DOVETAIL = {
    "AUTHENTICATE": "myapp.dovetail.authenticate",  # authenticate(token) -> user or None
    "AUTHORIZE": "myapp.dovetail.authorize",        # authorize(user, room, action) -> bool
    "HANDLE_WRITE": "myapp.dovetail.handle_write",  # handle_write(write) -> result
    "CHANNEL_LAYER": "default",                     # the alias of the channel layer
    "CACHE": "default",                             # the alias of the cache of the store feed
}
```

A value is the object, or the dotted path of the object. `CHANNEL_LAYER` and `CACHE` are aliases.
The other keys are the options of `dovetail_sync.server.Server`, in capitals. A hook can be a
plain function or an `async def` function. The server runs a plain one through `sync_to_async`,
so it can use the ORM.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from asgiref.sync import sync_to_async
from django.conf import settings
from django.core.exceptions import ImproperlyConfigured
from django.utils.module_loading import import_string

__all__ = ["OPTIONS", "run_sync", "server_options", "setting"]

# The keys of the setting that are options of the server.
OPTIONS = {
    "AUTHENTICATE": "authenticate",
    "AUTHORIZE": "authorize",
    "HANDLE_WRITE": "handle_write",
    "DOCS": "docs",
    "MERGE_UPDATES": "merge_updates",
    "NOTIFICATIONS": "notifications",
    "LIMITS": "limits",
    "AWARENESS_TIMEOUT": "awareness_timeout",
    "FANOUT": "fanout",
    "FEED_LOG": "feed_log",
    "ON_ERROR": "on_error",
    "ON_SESSION_END": "on_session_end",
    "ALLOW_ANONYMOUS": "allow_anonymous",
    "VALIDATE_UPDATE": "validate_update",
    "AUTHORIZE_AWARENESS": "authorize_awareness",
    "ON_WARNING": "on_warning",
}

# The keys of the setting that are aliases, with their defaults.
ALIASES = {"CHANNEL_LAYER": "default", "CACHE": "default"}


def setting() -> dict[str, Any]:
    """The setting DOVETAIL. It refuses a key that it does not know, as a typo."""
    value: dict[str, Any] = dict(getattr(settings, "DOVETAIL", {}))
    unknown = sorted(set(value) - set(OPTIONS) - set(ALIASES))
    if unknown:
        known = ", ".join(sorted([*OPTIONS, *ALIASES]))
        raise ImproperlyConfigured(f"DOVETAIL: unknown key {', '.join(unknown)}. The keys are {known}.")
    return value


def alias(key: str) -> str:
    """The alias of the channel layer (`CHANNEL_LAYER`) or of the cache (`CACHE`)."""
    return str(setting().get(key, ALIASES[key]))


def run_sync(fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
    """Runs a plain hook or store method in the thread of `sync_to_async`, as Django does."""
    return sync_to_async(fn)(*args, **kwargs)


def _load(value: Any) -> Any:
    return import_string(value) if isinstance(value, str) else value


def server_options() -> dict[str, Any]:
    """The keyword arguments of `dovetail_sync.server.Server` for the setting."""
    from .fanout import ChannelLayerFanout
    from .feed_log import CacheFeedLog
    from .stores import ModelDocPersistence, ModelNotificationStore

    value = setting()
    options = {name: _load(value[key]) for key, name in OPTIONS.items() if key in value}
    options.setdefault("fanout", ChannelLayerFanout(alias("CHANNEL_LAYER")))
    options.setdefault("feed_log", CacheFeedLog(alias("CACHE")))
    options.setdefault("notifications", ModelNotificationStore())
    options.setdefault("docs", ModelDocPersistence())
    options["run_sync"] = run_sync
    return options
