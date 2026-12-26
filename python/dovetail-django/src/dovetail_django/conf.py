"""``settings.DOVETAIL``: the options of the server.

Each hook is a function or the dotted path of a function. A sync hook runs in a thread
(``sync_to_async``), so it can use the ORM. An async hook runs in the event loop.
"""

from __future__ import annotations

import inspect
import warnings
from collections.abc import Callable
from typing import Any

from asgiref.sync import sync_to_async
from django.conf import settings
from django.core.exceptions import ImproperlyConfigured
from django.utils.module_loading import import_string
from dovetail_sync.server import Server

#: The setting of each hook, and its option of ``dovetail_sync.server.Server``.
HOOKS = {
    "AUTHENTICATE": "authenticate",
    "AUTHORIZE": "authorize",
    "HANDLE_WRITE": "handle_write",
    "ON_ERROR": "on_error",
    "ON_SESSION_END": "on_session_end",
    "VALIDATE_UPDATE": "validate_update",
    "AUTHORIZE_AWARENESS": "authorize_awareness",
    "MERGE_UPDATES": "merge_updates",
}
#: The settings that take an object, a class or the dotted path of one of them.
OBJECTS = {"DOCS": "docs", "NOTIFICATIONS": "notifications", "FEED_LOG": "feed_log", "FANOUT": "fanout"}
VALUES = {"LIMITS": "limits", "AWARENESS_TIMEOUT": "awareness_timeout", "ALLOW_ANONYMOUS": "allow_anonymous"}
OTHER = (
    "PATH",
    "SOCKETIO",
    "CHANNEL_LAYER",
    "CACHE",
    "ON_WARNING",
    "RELAY",
    "JOBS",
    "AUDIT",
    "LOCKS",
    "COMMENTS",
    "AI",
    "WEBHOOKS",
    "TILES",
    "SUPPORT",
)

#: A channel layer drops a message for a channel that is full. One channel of the process gets
#: the broadcasts of each room, so a small capacity loses frames.
MIN_CAPACITY = 1000


def options() -> dict[str, Any]:
    """``settings.DOVETAIL``, checked."""
    given = getattr(settings, "DOVETAIL", None) or {}
    known = {*HOOKS, *OBJECTS, *VALUES, *OTHER}
    unknown = sorted(set(given) - known)
    if unknown:
        raise ImproperlyConfigured(
            f"settings.DOVETAIL has unknown keys: {', '.join(unknown)}. "
            f"The keys are: {', '.join(sorted(known))}."
        )
    return given


def _load(value: Any) -> Any:
    return import_string(value) if isinstance(value, str) else value


def _is_async(function: Any) -> bool:
    if inspect.iscoroutinefunction(function):
        return True
    # An object with ``async def __call__``.
    plain = inspect.isfunction(function) or inspect.ismethod(function) or inspect.isbuiltin(function)
    return not plain and inspect.iscoroutinefunction(type(function).__call__)


def _hook(value: Any) -> Any:
    function = _load(value)
    return function if _is_async(function) else sync_to_async(function, thread_sensitive=True)


def _object(value: Any) -> Any:
    loaded = _load(value)
    return loaded() if isinstance(loaded, type) else loaded


def _module(
    name: str, store: Callable[[], Any], hooks: dict[str, tuple[str, Callable[[Any], Any]]] | None = None
) -> tuple[dict[str, Any], dict[str, Any]]:
    """The options of a module from its entry ``name`` of the settings.

    Gives the arguments that the settings make (the ``store``, and the ``hooks``), and the other
    options as they are. ``hooks`` has, for each setting, the argument and the function that
    loads its value. ``store`` makes the store when the settings have none.
    """
    given = {key.lower(): value for key, value in (options().get(name) or {}).items()}
    arguments: dict[str, Any] = {"store": _object(given.pop("store", None)) or store()}
    for setting, (argument, load) in (hooks or {}).items():
        hook = given.pop(setting, None)
        if hook is not None:
            arguments[argument] = load(hook)
    return arguments, given


def _arguments(given: dict[str, Any]) -> dict[str, Any]:
    """The options of the server that the settings give."""
    arguments = {name: _hook(given[key]) for key, name in HOOKS.items() if given.get(key) is not None}
    arguments |= {name: _object(given[key]) for key, name in OBJECTS.items() if given.get(key) is not None}
    return arguments | {name: given[key] for key, name in VALUES.items() if key in given}


def _link(alias: str, warn: Any) -> Any:
    """The link of this process to the channel layer ``alias``."""
    from .layer import LayerLink

    link = LayerLink(alias)
    if link.capacity < MIN_CAPACITY:
        warn(
            f"dovetail: the channel layer '{alias}' has a capacity of {link.capacity} for the channels "
            f"'dovetail*'. It drops the frames above it. Set channel_capacity to {MIN_CAPACITY} or more."
        )
    return link


def build() -> dict[str, Any]:
    """Makes the server of the settings. Gives it with the options of the ASGI app."""
    given = options()
    warn = _load(given["ON_WARNING"]) if given.get("ON_WARNING") else warnings.warn
    arguments = {"on_warning": warn, **_arguments(given)}
    if "notifications" not in arguments:
        from .notifications import ModelNotificationStore

        arguments["notifications"] = ModelNotificationStore()

    link = bus = None
    if given.get("CHANNEL_LAYER"):
        # More than one process: the members of a room and the SSE frames through the channel
        # layer, and the store feed in the cache.
        from .feed import CacheFeedLog
        from .layer import ChannelLayerFanout, LayerBus

        link = _link(given["CHANNEL_LAYER"], warn)
        arguments.setdefault("fanout", ChannelLayerFanout(link))
        arguments.setdefault("feed_log", CacheFeedLog())
        bus = LayerBus(link)

    return {
        "server": Server(**arguments),
        "path": given.get("PATH", "/dovetail"),
        "socketio": given.get("SOCKETIO", True),
        "bus": bus,
        "link": link,
    }
