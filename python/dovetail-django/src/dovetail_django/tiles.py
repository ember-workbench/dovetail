"""Live dashboard tiles for Django: the members of a dashboard see its numbers change.

::

    from dovetail_django import tiles

    tiles.set("orders", dashboard="sales", label="Orders today", value=120)
    tiles.increment("orders")

The tiles are in a Django cache, so a worker and a web process see the same tiles. A tile is a
``tile`` resource in the store feed, so it works on each transport. A worker process sends to
the web processes through the channel layer (``DOVETAIL["CHANNEL_LAYER"]``).

The functions of this module are for sync code (a view, a signal, a Celery task, a command).
Each has a twin for async code: ``aset``, ``aincrement``, ``aremove``, ``aget``, ``alist``,
``aflush``.
"""

from __future__ import annotations

import hashlib
import threading
from collections.abc import Callable
from typing import Any

from asgiref.sync import sync_to_async
from dovetail_sync.tiles import MAX_SERIES, STATUSES, TYPE, Board, room

from . import state

__all__ = [
    "MAX_SERIES",
    "STATUSES",
    "TYPE",
    "CacheTileStore",
    "aflush",
    "aget",
    "aincrement",
    "alist",
    "aremove",
    "aset",
    "board",
    "flush",
    "get",
    "increment",
    "list",
    "remove",
    "room",
    "set",
]

_list = list


class CacheTileStore:
    """The tiles in a Django cache, so each process sees the same tiles.

    The store reads and writes in two steps. Thus ``increment`` from two processes at the same
    instant can lose one of the two changes, and two new tiles of one room at the same instant
    can lose one of them from the list of the room until its next change. For a counter that
    must be exact, count in the database and give the result to ``set``.

    ``expires_in``: the seconds that a tile with no change stays in the cache. Default: 7 days.
    """

    def __init__(self, cache: Any = None, *, expires_in: int = 604_800) -> None:
        if cache is None:
            from django.core.cache import caches

            from .conf import options

            cache = caches[options().get("CACHE", "default")]
        self._cache = cache
        self._expires_in = expires_in

    async def save(self, tile: dict[str, Any], rooms: _list[str]) -> None:
        await sync_to_async(self._save, thread_sensitive=False)(tile, rooms)

    async def load(self, id: str) -> tuple[dict[str, Any], _list[str]] | None:
        entry = await sync_to_async(self._cache.get, thread_sensitive=False)(self._key(id))
        return (entry["tile"], entry["rooms"]) if entry else None

    async def list(self, room: str) -> _list[dict[str, Any]]:
        return await sync_to_async(self._list, thread_sensitive=False)(room)

    async def delete(self, id: str) -> None:
        await sync_to_async(self._cache.delete, thread_sensitive=False)(self._key(id))

    def _save(self, tile: dict[str, Any], rooms: _list[str]) -> None:
        self._cache.set(self._key(tile["id"]), {"tile": tile, "rooms": rooms}, self._expires_in)
        for name in rooms:
            ids = self._cache.get(self._index(name)) or []
            # Each write renews the life of the list, so the list lives as long as its tiles.
            self._cache.set(
                self._index(name), ids if tile["id"] in ids else [*ids, tile["id"]], self._expires_in
            )

    def _list(self, room: str) -> _list[dict[str, Any]]:
        ids = self._cache.get(self._index(room)) or []
        entries = self._cache.get_many([self._key(id) for id in ids]) if ids else {}
        live = [id for id in ids if room in (entries.get(self._key(id)) or {}).get("rooms", ())]
        if len(live) < len(ids):
            self._cache.set(self._index(room), live, self._expires_in)
        return [entries[self._key(id)]["tile"] for id in live]

    def _key(self, id: str) -> str:
        return f"dovetail:tile:{hashlib.sha256(id.encode('utf-8', 'surrogatepass')).hexdigest()[:40]}"

    def _index(self, room: str) -> str:
        # A room name can have characters that a cache refuses.
        return f"dovetail:tiles:{hashlib.sha256(room.encode('utf-8', 'surrogatepass')).hexdigest()[:40]}"


def _timer(wait: float, run: Callable[[], Any]) -> None:
    """Runs a coroutine function of the board after a wait, from a thread.

    Sync code has no event loop that stays, so a timer of an event loop can be lost.
    """
    refusal = "dovetail_django.tiles: the timer thread has an event loop"
    timer = threading.Timer(wait, lambda: state.wait(refusal, run))
    timer.daemon = True
    timer.start()


def board() -> Board:
    """The tile board of this process (``dovetail_sync.tiles.Board``).

    ``DOVETAIL["TILES"]`` has its options: ``STORE`` (an object, a class or a dotted path;
    default: ``CacheTileStore``), ``THROTTLE`` (seconds, default 1) and ``MAX_SERIES``.
    """
    built = state.built()
    if "tiles" not in built:
        from .conf import _object, options

        given = {key.lower(): value for key, value in (options().get("TILES") or {}).items()}
        store = _object(given.pop("store", None)) or CacheTileStore()
        built["tiles"] = Board(state.module_server(), store=store, timer=_timer, **given)
    return built["tiles"]


def _wait(name: str, function: Any, *args: Any, **kwargs: Any) -> Any:
    refusal = f"dovetail_django.tiles.{name} is for sync code. Use the async functions in async code."
    return state.wait(refusal, function, *args, **kwargs)


def set(id: Any, **change: Any) -> dict[str, Any]:
    """Makes a tile, or changes one. The options are those of ``Board.set``."""
    return _wait("set", board().set, id, **change)


def increment(id: Any, by: float = 1) -> dict[str, Any] | None:
    """Adds ``by`` to the number of a tile. None when there is no such tile."""
    return _wait("increment", board().increment, id, by)


def remove(id: Any) -> bool:
    """Takes a tile off its rooms. False when there is no such tile."""
    return _wait("remove", board().remove, id)


def get(id: Any) -> dict[str, Any] | None:
    return _wait("get", board().get, id)


def list(room: str) -> _list[dict[str, Any]]:
    """The tiles of a room, in the order of the dashboard."""
    return _wait("list", board().list, room)


def flush() -> None:
    """Sends the changes that wait for the end of their interval, now."""
    _wait("flush", board().flush)


async def aset(id: Any, **change: Any) -> dict[str, Any]:
    """``set`` for async code."""
    return await board().set(id, **change)


async def aincrement(id: Any, by: float = 1) -> dict[str, Any] | None:
    """``increment`` for async code."""
    return await board().increment(id, by)


async def aremove(id: Any) -> bool:
    """``remove`` for async code."""
    return await board().remove(id)


async def aget(id: Any) -> dict[str, Any] | None:
    """``get`` for async code."""
    return await board().get(id)


async def alist(room: str) -> _list[dict[str, Any]]:
    """``list`` for async code."""
    return await board().list(room)


async def aflush() -> None:
    """``flush`` for async code."""
    await board().flush()
