"""The memory stores: the defaults of the server, for development and tests.

Each method is async, so a host store with the same methods can wait for a database. A host
store can also have plain methods: the server runs them through its `run_sync` option.
"""

from __future__ import annotations

import copy
import math
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from fractions import Fraction
from typing import Any

from .protocol import encode

__all__ = ["MemoryDocPersistence", "MemoryFeedLog", "MemoryNotificationStore", "TooLarge"]


class TooLarge(Exception):
    """A store refuses a change over its size limit. The server answers it with `too-large`."""


class MemoryDocPersistence:
    """The stored CRDT updates of each document, as base64. The server does not read them.

    This store is for development and tests only: a host gives its own store (a database) to
    keep the updates after a restart and to share them between processes. `max_doc_bytes`
    limits each document (default 16 MiB of base64).
    """

    def __init__(self, max_doc_bytes: int = 16 * 1024 * 1024) -> None:
        self.max_doc_bytes = max_doc_bytes
        self._updates: dict[tuple[str, str], tuple[list[str], int]] = {}

    async def append(self, room: str, doc: str, update: str) -> None:
        updates, size = self._updates.get((room, doc), ([], 0))
        added = len(update.encode("utf-8"))
        if size + added > self.max_doc_bytes:
            raise TooLarge(f"The document is larger than {self.max_doc_bytes} bytes.")
        updates.append(update)
        self._updates[(room, doc)] = (updates, size + added)

    async def load(self, room: str, doc: str) -> list[str]:
        updates, _ = self._updates.get((room, doc), ([], 0))
        return list(updates)


@dataclass
class _Room:
    seq: int = 0
    base: int = 0
    floor: int = 0
    log: list[tuple[int, Any, int]] = field(default_factory=list)
    bytes: int = 0


class MemoryFeedLog:
    """The store feed of each room: the ops after a cursor, for a join with `since`.

    The cursors are `c<n>`. The first cursor of a room comes from the clock (in microseconds),
    so it is above each cursor of an earlier process (R11). This log is in memory, for
    development and tests. The clock gives the time in seconds, as `time.time`.
    """

    def __init__(
        self,
        history: int = 1000,
        history_bytes: int = 1024 * 1024,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self.history = history
        self.history_bytes = history_bytes
        self._clock = clock
        self._rooms: dict[str, _Room] = {}
        self._highest = 0

    async def append(self, room: str, ops: list[Any]) -> str:
        """Adds ops, and gives the cursor after them."""
        entry = self._rooms.setdefault(room, _Room())
        if entry.seq == 0:
            # Fraction keeps the exact value of the clock, as the Rational of Ruby does.
            start = max(math.floor(Fraction(self._clock()) * 1_000_000), self._highest)
            entry.seq = entry.base = entry.floor = start
        for op in ops:
            size = len(encode(op).encode("utf-8"))
            entry.seq += 1
            entry.log.append((entry.seq, op, size))
            entry.bytes += size
        self._highest = max(self._highest, entry.seq)
        self._trim(entry)
        return f"c{entry.seq}"

    async def cursor(self, room: str) -> str:
        entry = self._rooms.get(room)
        return f"c{entry.seq if entry else 0}"

    async def since(self, room: str, seq: int) -> list[tuple[int, Any]] | None:
        """The entries `(seq, op)` after `seq`, or None when the log does not have each of them.

        The cursor can be older than the log, or come from another process. Then the join gets
        `reset`.
        """
        entry = self._rooms.get(room) or _Room()
        if seq > entry.seq:
            return None
        if not (seq >= entry.floor or (seq == 0 and entry.floor == entry.base)):
            return None
        return [(at, op) for at, op, _ in entry.log if at > seq]

    async def size(self) -> int:
        """The rooms in the log."""
        return len(self._rooms)

    def _trim(self, entry: _Room) -> None:
        while len(entry.log) > self.history or (entry.log and entry.bytes > self.history_bytes):
            seq, _, size = entry.log.pop(0)
            entry.floor = seq
            entry.bytes -= size


def _all(n: dict[str, Any]) -> bool:
    return n["attributes"].get("archivedAt") is None


def _unread(n: dict[str, Any]) -> bool:
    return n["attributes"].get("archivedAt") is None and n["attributes"].get("readAt") is None


def _archived(n: dict[str, Any]) -> bool:
    return n["attributes"].get("archivedAt") is not None


class MemoryNotificationStore:
    """The notifications of each user (ADR 0009), in memory, for development and tests.

    The resources are JSON:API dicts. Each method gives copies. A read does not add a user.
    """

    FILTERS: dict[str, Callable[[dict[str, Any]], bool]] = {
        "all": _all,
        "unread": _unread,
        "archived": _archived,
    }

    def __init__(self) -> None:
        self._users: dict[str, list[dict[str, Any]]] = {}

    async def add(self, user_id: str, notification: dict[str, Any]) -> None:
        self._users.setdefault(user_id, []).append(copy.deepcopy(notification))

    async def users(self) -> int:
        """The users that have notifications."""
        return len(self._users)

    async def get(self, user_id: str, id: str) -> dict[str, Any] | None:
        found = self._find(user_id, id)
        return copy.deepcopy(found) if found is not None else None

    async def list(
        self,
        user_id: str,
        filter: str = "all",
        before: str | None = None,
        limit: int = 20,
    ) -> dict[str, Any]:
        """A page of notifications, the newest first: `{"data": [...], "next": ...}`.

        `next` is the `before` of the older page, or None.
        """
        keep = self.FILTERS[filter]
        size = min(max(_to_int(limit), 1), 100)
        items = list(reversed(self._of(user_id)))
        if before is not None:
            # The cursor can be a notification that left the filter, as one that is now read.
            at = next((i for i, n in enumerate(items) if n["id"] == before), None)
            items = items[at + 1 :] if at is not None else []
        items = [n for n in items if keep(n)]
        data = [copy.deepcopy(n) for n in items[:size]]
        return {"data": data, "next": data[-1]["id"] if len(items) > size else None}

    async def update(self, user_id: str, id: str, changes: dict[str, Any]) -> dict[str, Any] | None:
        """Changes `readAt`, `seenAt` or `archivedAt`. None when the user has no such notification."""
        found = self._find(user_id, id)
        if found is None:
            return None
        for key in ("readAt", "seenAt", "archivedAt"):
            if key in changes:
                found["attributes"][key] = changes[key]
        return copy.deepcopy(found)

    async def mark_all_read(self, user_id: str, at: str) -> list[dict[str, Any]]:
        """Sets `readAt` on each unread notification, and gives the ones that changed."""
        changed = [n for n in self._of(user_id) if _unread(n)]
        for n in changed:
            n["attributes"]["readAt"] = at
        return [copy.deepcopy(n) for n in changed]

    async def unread_count(self, user_id: str) -> int:
        return sum(1 for n in self._of(user_id) if _unread(n))

    def _of(self, user_id: str) -> list[dict[str, Any]]:
        return self._users.get(user_id, [])

    def _find(self, user_id: str, id: str) -> dict[str, Any] | None:
        return next((n for n in self._of(user_id) if n["id"] == id), None)


def _to_int(value: Any) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0
