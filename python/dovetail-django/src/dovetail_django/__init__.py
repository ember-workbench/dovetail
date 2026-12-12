"""Dovetail for Django. See https://ember-workbench.dev/dovetail/.

- `DovetailConsumer` (in `dovetail_django.consumer`): the Channels consumer of the protocol.
- `@broadcasts` and `@notifies` (in `dovetail_django.decorators`): the model decorators.
- `dovetail_django.urls`: the notification endpoints.
- `dovetail_django.socketio.application(app)`: Socket.IO around the ASGI app (the extra `socketio`).

The functions of this module use the one server of the process. `notify`, `publish` and `remove`
are for sync code (a view, a signal). Async code uses `anotify`, `apublish` and `aremove`.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Mapping
from typing import TYPE_CHECKING, Any

from asgiref.sync import async_to_sync
from django.core.signals import setting_changed
from django.dispatch import receiver

from .ids import identifier

if TYPE_CHECKING:
    from dovetail_sync.server import Server

__version__ = "1.0.0"

__all__ = [
    "SWEEP_EVERY",
    "__version__",
    "anotify",
    "apublish",
    "aremove",
    "get_fanout",
    "notify",
    "publish",
    "remove",
    "reset",
    "server",
    "start_sweeps",
]

# The seconds between two sweeps of the old awareness states and of the fanout.
SWEEP_EVERY = 5

_log = logging.getLogger("dovetail_django")
_server: Server | None = None
_tasks: list[asyncio.Task[None]] = []


def server() -> Server:
    """The server of this process. It starts on first use, with the setting DOVETAIL."""
    global _server
    if _server is None:
        from dovetail_sync.server import Server

        from .conf import alias, server_options
        from .feed_log import CacheFeedLog, atomic

        options = server_options()
        made = Server(**options)
        feed_log = options["feed_log"]
        if isinstance(feed_log, CacheFeedLog):
            name = alias("CACHE") if isinstance(feed_log._cache_value, str) else None
            problem = atomic(feed_log, name)
            if problem:
                warn = options.get("on_warning")
                (warn or _log.warning)(problem)
        _server = made
    return _server


def get_fanout() -> Any:
    """The fanout of the server: by default a `ChannelLayerFanout`."""
    return server()._fanout


def start_sweeps() -> None:
    """Starts the sweeps of this process in the running loop: the awareness and the fanout.

    The consumer calls it at each connect. A second call does nothing.
    """
    made = server()
    made.start_awareness_sweep(SWEEP_EVERY)
    if not any(not task.done() for task in _tasks):
        _tasks.clear()
        _tasks.append(asyncio.get_running_loop().create_task(_sweep_fanout(made)))


async def _sweep_fanout(made: Server) -> None:
    sweep = getattr(made._fanout, "sweep", None)
    if sweep is None:
        return
    while True:
        await asyncio.sleep(SWEEP_EVERY)
        try:
            await sweep()
        except Exception:
            _log.exception("dovetail: the sweep of the fanout failed")


def _identifier(user: Any) -> str:
    pk = getattr(user, "pk", None)
    return str(pk) if pk is not None else str(user)


async def anotify(user: Any, *, verb: str, actor: Any, target: Any, **options: Any) -> dict[str, Any]:
    """Notifies a user (a model instance or an id) on the per-user room (ADR 0009).

    `actor` and `target` are model instances or JSON:API identifiers.
    """
    return await server().notify(
        _identifier(user), verb=verb, actor=identifier(actor), target=identifier(target), **options
    )


def notify(user: Any, *, verb: str, actor: Any, target: Any, **options: Any) -> dict[str, Any]:
    """`anotify` for sync code."""
    result: dict[str, Any] = async_to_sync(anotify)(user, verb=verb, actor=actor, target=target, **options)
    return result


async def apublish(room: str, document: Mapping[str, Any]) -> str:
    """Sends a JSON:API document to the store feed of a room. Gives the cursor after it."""
    return await server().publish(room, document)


def publish(room: str, document: Mapping[str, Any]) -> str:
    """`apublish` for sync code."""
    cursor: str = async_to_sync(apublish)(room, document)
    return cursor


async def aremove(room: str, ref: Mapping[str, Any]) -> str:
    """Sends the delete of one record to the store feed of a room. Gives the cursor after it."""
    return await server().remove(room, ref)


def remove(room: str, ref: Mapping[str, Any]) -> str:
    """`aremove` for sync code."""
    cursor: str = async_to_sync(aremove)(room, ref)
    return cursor


def reset() -> None:
    """Forgets the server and stops its sweeps. For tests, and for a change of the setting."""
    global _server
    for task in [*_tasks, *([_server._sweeper] if _server is not None and _server._sweeper else [])]:
        if not task.done() and not task.get_loop().is_closed():
            task.cancel()
    _tasks.clear()
    _server = None


@receiver(setting_changed)
def _setting_changed(*, setting: str, **kwargs: Any) -> None:
    if setting in ("DOVETAIL", "CACHES", "CHANNEL_LAYERS"):
        reset()
