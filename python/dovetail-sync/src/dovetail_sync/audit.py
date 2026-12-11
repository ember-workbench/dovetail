"""The audit trail: who did what to which record, and when.

An event is an ``audit-event`` resource in the store feed, so it needs no new message and works
on each transport. The events of one record are a hash chain, so a removed or changed event
shows::

    audit = Trail(server)
    await audit.record(
        "updated",
        actor={"type": "user", "id": str(user.id)},
        target={"type": "note", "id": str(note.id)},
        changes={"title": ["Plan", "Plan B"]},
    )
"""

from __future__ import annotations

import asyncio
import copy
import datetime
import hashlib
import json
import re
import time
import uuid
from collections.abc import Callable, Iterable
from typing import Any

from .server import call

TYPE = "audit-event"
#: The text in place of a value that does not go into an event.
REDACTED = "[redacted]"
_SECRET = re.compile(r"password|secret|token|key", re.IGNORECASE)

Event = dict[str, Any]


class Conflict(Exception):
    """A store raises it from ``append`` when another process took the place of the event in the
    chain. The trail then makes the event again at the new end of the chain."""


def identifier(ref: Any) -> dict[str, str]:
    """``{"type": ..., "id": ...}`` with strings."""
    return {"type": str(ref.get("type") or ""), "id": str(ref.get("id") or "")}


def room(target: Any) -> str:
    """The room of the audit trail of one record."""
    ref = identifier(target)
    if not ref["type"] or not ref["id"]:
        raise ValueError("dovetail: audit.room needs a type and an id")
    return f"audit:{ref['type']}:{ref['id']}"


def canonical(event: Event) -> str:
    """The text that the hash of an event covers: JSON with sorted keys and no white space.

    Each server makes the same text.
    """
    attributes = event["attributes"]
    names = ("action", "at", "changes", "summary", "metadata", "seq", "previousHash")
    covered = {name: attributes.get(name) for name in names}
    covered["id"] = event["id"]
    covered["actor"] = event["relationships"]["actor"]["data"]
    covered["target"] = event["relationships"]["target"]["data"]
    return json.dumps(covered, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


def hash_of(event: Event) -> str:
    """SHA-256 of the text of an event, in hex."""
    return hashlib.sha256(canonical(event).encode("utf-8")).hexdigest()


def verify(events: Iterable[Event]) -> dict[str, Any]:
    """Checks a chain, the oldest event first.

    Gives ``{"ok": True, "count": n}``, or the first event that is wrong:
    ``{"ok": False, "count": n, "seq": ..., "id": ..., "reason": ...}`` with the reason
    ``"order"``, ``"link"`` or ``"hash"``.
    """
    events = list(events)
    previous = None
    for index, event in enumerate(events):
        attributes = event["attributes"]
        reason = None
        if attributes["seq"] != index + 1:
            reason = "order"
        elif attributes["previousHash"] != previous:
            reason = "link"
        elif hash_of(event) != attributes["hash"]:
            reason = "hash"
        if reason:
            return {
                "ok": False,
                "count": len(events),
                "seq": attributes["seq"],
                "id": event["id"],
                "reason": reason,
            }
        previous = attributes["hash"]
    return {"ok": True, "count": len(events)}


class MemoryAuditStore:
    """The events in the memory of one process. For one process, and for tests.

    A store has ``last(target)``, ``append(event, rooms)``, ``list(room, limit=50, before=None)``
    (the newest first; ``before`` is the id of an event) and ``chain(target)`` (the oldest
    first). The methods can be coroutine functions. With more than one process, a store must
    raise ``Conflict`` for a second event with the same record and ``seq``.
    """

    def __init__(self) -> None:
        self._chains: dict[tuple[str, str], list[Event]] = {}
        self._rooms: dict[str, list[Event]] = {}

    def last(self, target: Any) -> Event | None:
        chain = self._chains.get(self._key(target))
        return copy.deepcopy(chain[-1]) if chain else None

    def append(self, event: Event, rooms: list[str]) -> None:
        event = copy.deepcopy(event)
        self._chains.setdefault(self._key(event["relationships"]["target"]["data"]), []).append(event)
        for name in rooms:
            self._rooms.setdefault(name, []).append(event)

    def list(self, room: str, limit: int = 50, before: str | None = None) -> list[Event]:
        events = self._rooms.get(room, [])
        end = len(events)
        if before is not None:
            end = next((index for index, event in enumerate(events) if event["id"] == before), 0)
        return copy.deepcopy(events[max(end - limit, 0) : end][::-1])

    def chain(self, target: Any) -> list[Event]:
        return copy.deepcopy(self._chains.get(self._key(target), []))

    def _key(self, target: Any) -> tuple[str, str]:
        ref = identifier(target)
        return ref["type"], ref["id"]


class Trail:
    """Keeps an audit trail on a Dovetail server.

    ``redact``: the fields whose values do not go into an event: a list of names, or a function
    that gets a name. The event still says that the field changed. Default: a name with
    ``password``, ``secret``, ``token`` or ``key``. ``snapshot``: the newest events that a member
    gets when it joins a room (0 sends none). ``otel``: the OpenTelemetry API, an object with
    ``propagate`` (default: the ``opentelemetry`` package, when the app has it; None for no
    traces).
    """

    def __init__(
        self,
        server: Any,
        *,
        store: Any = None,
        clock: Callable[[], float] = time.time,
        id: Callable[[], Any] | None = None,
        redact: Iterable[str] | Callable[[str], bool] | None = None,
        snapshot: int = 50,
        otel: Any = "default",
    ) -> None:
        self._server = server
        self._store = store or MemoryAuditStore()
        self._clock = clock
        self._make_id = id or (lambda: str(uuid.uuid4()))
        if callable(redact):
            self._secret = redact
        elif redact is not None:
            names = {str(name) for name in redact}
            self._secret = lambda field: field in names
        else:
            self._secret = lambda field: bool(_SECRET.search(field))
        self._snapshot_size = snapshot
        self._otel = _opentelemetry() if otel == "default" else otel
        self._locks: dict[tuple[str, str], asyncio.Lock] = {}
        self._stop = server.snapshot(self._snapshot)

    async def record(
        self,
        action: str,
        *,
        target: Any,
        actor: Any = None,
        changes: dict[str, Any] | None = None,
        summary: str | None = None,
        metadata: dict[str, Any] | None = None,
        rooms: str | Iterable[str] | None = None,
        id: Any = None,
        traceparent: str | None = None,
    ) -> Event:
        """Makes an event, stores it and sends it to its rooms. ``actor`` is None for the system.

        ``rooms``: default the audit room of the target, ``audit:<type>:<id>``.
        """
        target = identifier(target)
        if rooms is None:
            names = [room(target)]
        else:
            names = [rooms] if isinstance(rooms, str) else [str(name) for name in rooms]
        event: Event = {
            "type": TYPE,
            "id": str(self._make_id() if id is None else id),
            "attributes": {
                "action": str(action),
                "at": _timestamp(self._clock()),
                "changes": self._redacted(changes),
                "summary": summary,
                "metadata": _plain(metadata or {}),
                "seq": None,
                "previousHash": None,
                "hash": None,
                # The trace is the one of the caller, not of the event before it in the queue.
                "traceparent": traceparent or self._active_trace(),
            },
            "relationships": {
                "actor": {"data": identifier(actor) if actor is not None else None},
                "target": {"data": target},
            },
        }
        key = (target["type"], target["id"])
        lock = self._locks.setdefault(key, asyncio.Lock())
        # One event of a record at a time, so two events do not get the same place.
        async with lock:
            await self._link(event, target, names)
        if not lock.locked():
            self._locks.pop(key, None)
        # A copy, because the feed log of the server keeps the document.
        for name in names:
            await self._server.publish(name, {"data": copy.deepcopy(event)})
        return event

    async def list(self, room: str, limit: int = 50, before: str | None = None) -> list[Event]:
        """The events of a room, the newest first, for a route that loads older events."""
        return list(await call(self._store.list, room, limit, before))

    async def verify(self, target: Any) -> dict[str, Any]:
        """Checks the hash chain of a record. See ``verify`` of this module."""
        return verify(await call(self._store.chain, identifier(target)))

    def stop(self) -> None:
        """Removes the snapshot provider."""
        self._stop()

    async def _link(self, event: Event, target: dict[str, str], rooms: list[str]) -> None:
        attributes = event["attributes"]
        for tries in range(5, 0, -1):
            last = await call(self._store.last, target)
            attributes["seq"] = (last["attributes"]["seq"] if last else 0) + 1
            attributes["previousHash"] = last["attributes"]["hash"] if last else None
            attributes["hash"] = hash_of(event)
            try:
                await call(self._store.append, event, rooms)
                return
            except Conflict:
                if tries == 1:
                    raise

    async def _snapshot(self, name: str, user: Any) -> list[dict[str, Any]] | None:
        if self._snapshot_size <= 0:
            return None
        newest = list(await call(self._store.list, name, self._snapshot_size))
        # One document, the oldest first, so a client adds them in the order of the chain.
        return [{"data": newest[::-1]}] if newest else None

    def _redacted(self, changes: dict[str, Any] | None) -> dict[str, Any] | None:
        if changes is None:
            return None
        return {
            str(field): [REDACTED, REDACTED] if self._secret(str(field)) else _plain(list(change))
            for field, change in changes.items()
        }

    def _active_trace(self) -> str | None:
        if not self._otel:
            return None
        carrier: dict[str, str] = {}
        self._otel.propagate.inject(carrier)
        return carrier.get("traceparent")


def _opentelemetry() -> Any:
    try:
        from opentelemetry import propagate
    except ImportError:
        return None
    import types

    return types.SimpleNamespace(propagate=propagate)


def _timestamp(seconds: float) -> str:
    at = datetime.datetime.fromtimestamp(seconds, datetime.UTC)
    return at.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _plain(value: Any) -> Any:
    """JSON values, as the wire has them."""
    return json.loads(json.dumps(value, allow_nan=False))
