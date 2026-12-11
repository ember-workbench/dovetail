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
import datetime
import math
import time
from collections.abc import Callable, Iterable
from typing import Any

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
        tile, known = found if found else (None, None)
        if rooms is not None:
            names = [rooms] if isinstance(rooms, str) else [str(name) for name in rooms]
        elif dashboard is not None:
            names = [room(dashboard)]
        else:
            names = list(known or [])
        if not names:
            raise ValueError("dovetail: a new tile needs a dashboard or rooms")
        before = tile["attributes"] if tile else {}
        label = str(label if label is not None else before.get("label") or "")
        if not label:
            raise ValueError("dovetail: a new tile needs a label")
        series = list(before.get("series") or [])
        if _number(value) and sample:
            series.append(value)

        def pick(given: Any, name: str) -> Any:
            return before.get(name) if given is KEEP else given

        at = datetime.datetime.fromtimestamp(self._clock(), datetime.UTC)
        tile = {
            "type": TYPE,
            "id": id,
            "attributes": {
                "label": label,
                "value": pick(value, "value"),
                "unit": pick(unit, "unit"),
                "description": pick(description, "description"),
                "previous": pick(previous, "previous"),
                "series": series[-self._max_series :] if self._max_series else [],
                "status": pick(status, "status"),
                "position": position if position is not None else before.get("position", 0),
                "updatedAt": at.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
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


def _check(value: Any, status: Any) -> None:
    good = (
        value is KEEP or value is None or isinstance(value, str) or (_number(value) and math.isfinite(value))
    )
    if not good:
        raise ValueError("dovetail: the value of a tile is a finite number, a text or None")
    if status is not KEEP and status is not None and status not in STATUSES:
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
