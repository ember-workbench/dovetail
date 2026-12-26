"""Live dashboard tiles: a server sends the numbers of a dashboard to the members of its room.

A tile is a ``tile`` resource in the store feed, so it needs no new message and works on each
transport. The app gives each value: the module does not read a database or a metric::

    board = Board(server)
    await board.set("orders", dashboard="sales", label="Orders today", value=120)
    await board.increment("orders")
"""

from __future__ import annotations

import asyncio
import copy
import math
import time
from collections.abc import Callable, Iterable
from typing import Any

from ._shared import iso, room_names
from .server import call

TYPE = "tile"
STATUSES = ("ok", "warn", "critical")
MAX_SERIES = 120


class _Keep:
    """A marker for "this call does not change this attribute", because None is a value."""

    def __repr__(self) -> str:
        return "KEEP"


KEEP: Any = _Keep()


def room(dashboard: Any) -> str:
    """The room of a dashboard: its tiles go there."""
    if not str(dashboard or ""):
        raise ValueError("dovetail: tiles.room needs a dashboard name")
    return f"dashboard:{dashboard}"


class MemoryTileStore:
    """The tiles in the memory of one process. For one process, and for tests.

    A store has ``save(tile, rooms)``, ``load(id)`` (gives ``(tile, rooms)`` or None),
    ``list(room)`` (the tiles of a room) and ``delete(id)``. The methods can be coroutine
    functions.
    """

    def __init__(self) -> None:
        self._tiles: dict[str, tuple[dict[str, Any], list[str]]] = {}

    def save(self, tile: dict[str, Any], rooms: list[str]) -> None:
        self._tiles[tile["id"]] = (copy.deepcopy(tile), list(rooms))

    def load(self, id: str) -> tuple[dict[str, Any], list[str]] | None:
        entry = self._tiles.get(id)
        return (copy.deepcopy(entry[0]), list(entry[1])) if entry else None

    def list(self, room: str) -> list[dict[str, Any]]:
        return [copy.deepcopy(tile) for tile, rooms in self._tiles.values() if room in rooms]

    def delete(self, id: str) -> None:
        self._tiles.pop(id, None)


class Board:
    """The live tiles of a Dovetail server.

    ``throttle``: the shortest time in seconds between two messages of one tile; a value that
    changes more often goes out at the end of the interval. ``max_series``: the most points of
    the series of a tile (120 at most). ``store``: with more than one process, a store that the
    processes share. ``timer``: a function that gets a wait in seconds and a coroutine function,
    and runs the function after the wait (default: a timer of the event loop that runs now).
    ``otel``: an object with ``get_meter``, as the module ``opentelemetry.metrics`` (default:
    that module, when it is installed). With it, each number is also a point of the gauge
    ``dovetail.tile.value``.
    """

    # skillsaw-exempt CQ-PARAM: a public constructor, and each parameter is a keyword option of the board
    def __init__(
        self,
        server: Any,
        *,
        store: Any = None,
        clock: Callable[[], float] = time.time,
        throttle: float = 1,
        max_series: int = 60,
        timer: Callable[[float, Callable[[], Any]], Any] | None = None,
        otel: Any = "default",
    ) -> None:
        self._server = server
        self._store = store or MemoryTileStore()
        self._clock = clock
        self._throttle = throttle
        self._max_series = min(max(int(max_series), 0), MAX_SERIES)
        self._timer = timer or self._loop_timer
        self._gauge = _gauge(_opentelemetry() if otel == "default" else otel)
        self._sent: dict[str, dict[str, Any]] = {}
        self._tasks: set[asyncio.Task[Any]] = set()
        self._stopped = False
        self._stop = server.snapshot(self._snapshot)

    # skillsaw-exempt CQ-PARAM: a public method, and the parameters are the fields of a tile
    async def set(
        self,
        id: Any,
        *,
        dashboard: Any = None,
        rooms: str | Iterable[str] | None = None,
        label: str | None = None,
        value: Any = KEEP,
        unit: Any = KEEP,
        description: Any = KEEP,
        previous: Any = KEEP,
        status: Any = KEEP,
        position: float | None = None,
        sample: bool = True,
    ) -> dict[str, Any]:
        """Makes a tile, or changes one: a later call gives only what changes.

        Each number is a new point of the series, unless ``sample=False``. A new tile needs
        ``label``, and ``dashboard`` (the tile goes to the room ``dashboard:<name>``) or
        ``rooms``.
        """
        id = str(id)
        _check(value, status)
        found = await call(self._store.load, id)
        old, known = found or ({"attributes": {}}, [])
        before = old["attributes"]
        names = _names(rooms, dashboard, known)
        tile = {
            "type": TYPE,
            "id": id,
            "attributes": {
                "label": _label(label, before),
                "value": _pick(value, before, "value"),
                "unit": _pick(unit, before, "unit"),
                "description": _pick(description, before, "description"),
                "previous": _pick(previous, before, "previous"),
                "series": self._series(before, value if sample else KEEP),
                "status": _pick(status, before, "status"),
                "position": before.get("position", 0) if position is None else position,
                "updatedAt": iso(self._clock()),
            },
        }
        await call(self._store.save, tile, names)
        if self._gauge is not None and _number(value):
            self._gauge.set(value, {"dovetail.tile.id": id})
        await self._publish_later(tile, names)
        return copy.deepcopy(tile)

    async def increment(self, id: Any, by: float = 1) -> dict[str, Any] | None:
        """Adds ``by`` to the number of a tile. None when there is no such tile."""
        found = await call(self._store.load, str(id))
        if not found:
            return None
        value = found[0]["attributes"]["value"]
        if not _number(value):
            raise ValueError(f"dovetail: the value of the tile {id} is not a number")
        return await self.set(id, value=value + by)

    async def remove(self, id: Any) -> bool:
        """Takes a tile off its rooms. False when there is no such tile."""
        id = str(id)
        found = await call(self._store.load, id)
        if not found:
            return False
        await call(self._store.delete, id)
        self._sent.pop(id, None)
        for name in found[1]:
            await self._server.remove(name, {"type": TYPE, "id": id})
        return True

    async def get(self, id: Any) -> dict[str, Any] | None:
        found = await call(self._store.load, str(id))
        return found[0] if found else None

    async def list(self, room: str) -> list[dict[str, Any]]:
        """The tiles of a room, in the order of the dashboard."""
        found = await call(self._store.list, room)
        return sorted(found, key=lambda tile: (tile["attributes"]["position"], tile["id"]))

    async def flush(self) -> None:
        """Sends the changes that wait for the end of their interval, now."""
        for id in list(self._sent):
            await self.send_waiting(id)

    async def send_waiting(self, id: str) -> None:
        """Sends the change of one tile that waits, if there is one. The timer calls it."""
        state = self._sent.get(id)
        waiting = state.pop("waiting", None) if state else None
        if waiting:
            await self._publish(*waiting)

    def stop(self) -> None:
        """Removes the snapshot provider, and sends no more messages."""
        self._stopped = True
        self._sent.clear()
        self._stop()

    def _series(self, before: dict[str, Any], value: Any) -> list[Any]:
        """The points of a tile, with ``value`` as the last one when it is a number."""
        series = [*(before.get("series") or []), *([value] if _number(value) else [])]
        return series[-self._max_series :] if self._max_series else []

    async def _publish_later(self, tile: dict[str, Any], rooms: list[str]) -> None:
        """At most one message of a tile in each interval, and the last value at its end."""
        id = tile["id"]
        state = self._sent.get(id)
        left = state["at"] + self._throttle - self._clock() if state else 0
        if left <= 0:
            await self._publish(tile, rooms)
            return
        planned = "waiting" in state
        state["waiting"] = (tile, rooms)
        if not planned:

            async def run() -> None:
                await self.send_waiting(id)

            self._timer(left, run)

    async def _publish(self, tile: dict[str, Any], rooms: list[str]) -> None:
        if self._stopped:
            return
        self._sent.setdefault(tile["id"], {})["at"] = self._clock()
        # A copy for each room, because the feed log of the server keeps the document.
        for name in rooms:
            await self._server.publish(name, {"data": copy.deepcopy(tile)})

    async def _snapshot(self, name: str, user: Any) -> list[dict[str, Any]]:
        return [{"data": tile} for tile in await self.list(name)]

    def _loop_timer(self, wait: float, run: Callable[[], Any]) -> None:
        loop = asyncio.get_running_loop()

        def start() -> None:
            task = loop.create_task(run())
            self._tasks.add(task)
            task.add_done_callback(self._tasks.discard)

        loop.call_later(wait, start)


def _number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _names(rooms: str | Iterable[str] | None, dashboard: Any, known: list[str]) -> list[str]:
    """The rooms of a tile: the ones of the call, or the ones that the tile has."""
    names = room_names(rooms, lambda: list(known) if dashboard is None else [room(dashboard)])
    if not names:
        raise ValueError("dovetail: a new tile needs a dashboard or rooms")
    return names


def _pick(given: Any, before: dict[str, Any], name: str) -> Any:
    """The value that a call gives for an attribute, or the value that the tile has."""
    return before.get(name) if given is KEEP else given


def _label(given: str | None, before: dict[str, Any]) -> str:
    label = str(given if given is not None else before.get("label") or "")
    if not label:
        raise ValueError("dovetail: a new tile needs a label")
    return label


def _check(value: Any, status: Any) -> None:
    keeps = value is KEEP or value is None
    good = math.isfinite(value) if _number(value) else keeps or isinstance(value, str)
    if not good:
        raise ValueError("dovetail: the value of a tile is a finite number, a text or None")
    if status not in (KEEP, None, *STATUSES):
        raise ValueError(f"dovetail: the status of a tile is one of {', '.join(STATUSES)}")


def _gauge(otel: Any) -> Any:
    """The gauge of the OpenTelemetry metrics API, when the app has that API."""
    if otel is None or not hasattr(otel, "get_meter"):
        return None
    meter = otel.get_meter("dovetail")
    if not hasattr(meter, "create_gauge"):
        return None
    return meter.create_gauge("dovetail.tile.value", description="The value of a dashboard tile")


def _opentelemetry() -> Any:
    try:
        from opentelemetry import metrics
    except ImportError:
        return None
    return metrics
