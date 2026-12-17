"""Dovetail for Django: real-time and offline sync. See https://ember-workbench.dev/dovetail/.

::

    # settings.py
    INSTALLED_APPS = [..., "dovetail_django"]
    DOVETAIL = {"AUTHENTICATE": "notes.live.authenticate", "AUTHORIZE": "notes.live.authorize"}

    # asgi.py
    application = dovetail_django.asgi.application(get_asgi_application())
"""

from __future__ import annotations

import asyncio
from typing import Any

from asgiref.sync import async_to_sync, sync_to_async

from . import state
from .broadcast import broadcasts, notifies

__version__ = "2.0.1"

__all__ = [
    "__version__",
    "anotify",
    "apublish",
    "aremove",
    "broadcasts",
    "notifies",
    "notify",
    "publish",
    "remove",
    "reset",
    "server",
]


def server() -> Any:
    """The Dovetail server of this process, made from ``settings.DOVETAIL``."""
    return state.server()


def reset() -> None:
    """Forgets the server of this process, so the next call reads the settings again. For tests."""
    state.reset()


def _user_id(user: Any) -> str:
    return str(user.pk) if hasattr(user, "pk") else str(user)


def _relay() -> bool:
    """True when the settings name a relay: each send then goes through it."""
    from . import relay

    return relay.setting() is not None


async def _async(name: str, *args: Any, **kwargs: Any) -> Any:
    if _relay():
        from . import relay

        # The client of the relay blocks, so it runs in a thread.
        return await sync_to_async(relay.send, thread_sensitive=False)(name, *args, **kwargs)
    return await getattr(state.server(), name)(*args, **kwargs)


def _sync(name: str, *args: Any, **kwargs: Any) -> Any:
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        pass
    else:
        raise RuntimeError(
            f"dovetail_django.{name} is for sync code. Use dovetail_django.a{name} in async code."
        )
    if _relay():
        from . import relay

        return relay.send(name, *args, **kwargs)
    method = getattr(state.server(), name)
    loop = state.loop()
    # The connections of this process are in one event loop, and their queues are not safe for
    # another thread. Thus the work goes to that loop.
    if loop is not None and loop.is_running():
        return asyncio.run_coroutine_threadsafe(method(*args, **kwargs), loop).result()
    return async_to_sync(method)(*args, **kwargs)


def publish(room: str, document: dict[str, Any]) -> str:
    """Sends a JSON:API document to the store feed of a room. Gives the cursor after it."""
    return _sync("publish", room, document)


def remove(room: str, ref: dict[str, str]) -> str:
    """Sends the delete of one record to the store feed of a room. Gives the cursor after it."""
    return _sync("remove", room, ref)


def notify(user: Any, **options: Any) -> dict[str, Any]:
    """Makes a notification for a user (a model instance or an id), stores it and sends it.

    The options are ``verb``, ``actor``, ``target``, ``id`` and ``attributes``.
    """
    return _sync("notify", _user_id(user), **options)


async def apublish(room: str, document: dict[str, Any]) -> str:
    """``publish`` for async code."""
    return await _async("publish", room, document)


async def aremove(room: str, ref: dict[str, str]) -> str:
    """``remove`` for async code."""
    return await _async("remove", room, ref)


async def anotify(user: Any, **options: Any) -> dict[str, Any]:
    """``notify`` for async code."""
    return await _async("notify", _user_id(user), **options)
