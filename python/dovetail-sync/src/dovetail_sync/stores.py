"""The memory stores of the server. They are for development and tests only."""

from __future__ import annotations

import copy
import json
import time
from collections.abc import Callable
from typing import Any

Notification = dict[str, Any]


class TooLarge(Exception):
    """A store refuses a change over its size limit. The server answers it with ``too-large``."""


class MemoryDocPersistence:
    """The stored CRDT updates of each document, as base64. The server does not read them.

    A host gives its own store (a database) to keep the updates after a restart and to share them
    between processes. ``max_doc_bytes`` limits each document (default 16 MiB of base64).
    """

    def __init__(self, max_doc_bytes: int = 16 * 1024 * 1024) -> None:
        self._max_doc_bytes = max_doc_bytes
        self._updates: dict[tuple[str, str], tuple[list[str], int]] = {}

    def append(self, room: str, doc: str, update: str) -> None:
        updates, size = self._updates.get((room, doc), ([], 0))
        if size + len(update) > self._max_doc_bytes:
            raise TooLarge(f"The document is larger than {self._max_doc_bytes} bytes.")
        updates.append(update)
        self._updates[(room, doc)] = (updates, size + len(update))

    def load(self, room: str, doc: str) -> list[str]:
        return list(self._updates.get((room, doc), ([], 0))[0])


class _RoomLog:
    __slots__ = ("base", "bytes", "floor", "log", "seq")

    def __init__(self) -> None:
        self.seq = self.base = self.floor = 0
        self.log: list[tuple[int, dict[str, Any], int]] = []
        self.bytes = 0


class MemoryFeedLog:
    """The store feed of each room: the ops after a cursor, for a join with ``since``.

    The cursors are ``c<n>``. The first cursor of a room comes from the clock (in microseconds),
    so it is above each cursor of an earlier process.
    """

    def __init__(
        self,
        history: int = 1000,
        history_bytes: int = 1024 * 1024,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._history = history
        self._history_bytes = history_bytes
        self._clock = clock
        self._rooms: dict[str, _RoomLog] = {}
        self._highest = 0

    def append(self, room: str, ops: list[dict[str, Any]]) -> str:
        """Adds ops, and gives the cursor after them."""
        entry = self._rooms.setdefault(room, _RoomLog())
        if entry.seq == 0:
            entry.seq = entry.base = entry.floor = max(int(self._clock() * 1_000_000), self._highest)
        for op in ops:
            size = len(json.dumps(op, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))
            entry.seq += 1
            entry.log.append((entry.seq, op, size))
            entry.bytes += size
        self._highest = max(self._highest, entry.seq)
        while len(entry.log) > self._history or (entry.log and entry.bytes > self._history_bytes):
            seq, _, size = entry.log.pop(0)
            entry.floor = seq
            entry.bytes -= size
        return f"c{entry.seq}"

    def cursor(self, room: str) -> str:
        entry = self._rooms.get(room)
        return f"c{entry.seq if entry else 0}"

    def since(self, room: str, seq: int) -> list[tuple[int, dict[str, Any]]] | None:
        """The entries ``(seq, op)`` after ``seq``, or None when the log does not have each of them.

        That is: the cursor is older than the log, or it comes from another process. Then the join
        gets ``reset``.
        """
        entry = self._rooms.get(room) or _RoomLog()
        if seq > entry.seq:
            return None
        if not (seq >= entry.floor or (seq == 0 and entry.floor == entry.base)):
            return None
        return [(at, op) for at, op, _ in entry.log if at > seq]

    def __len__(self) -> int:
        """The rooms in the log."""
        return len(self._rooms)


def _open(notification: Notification) -> bool:
    return notification["attributes"].get("archivedAt") is None


def _unread(notification: Notification) -> bool:
    return _open(notification) and notification["attributes"].get("readAt") is None


FILTERS: dict[str, Callable[[Notification], bool]] = {
    "all": _open,
    "unread": _unread,
    "archived": lambda notification: not _open(notification),
}


def _older(items: list[Notification], id: str) -> list[Notification]:
    """The notifications after the one with this id, in a list with the newest first.

    The notification can be out of the filter now, as after a mark read.
    """
    at = next((index for index, n in enumerate(items) if n["id"] == id), len(items))
    return items[at + 1 :]


class MemoryNotificationStore:
    """The notifications of each user (ADR 0009), as JSON:API resources. A read adds no user."""

    def __init__(self) -> None:
        self._users: dict[str, list[Notification]] = {}

    def add(self, user_id: str, notification: Notification) -> None:
        self._users.setdefault(user_id, []).append(copy.deepcopy(notification))

    @property
    def users(self) -> int:
        """The users that have notifications."""
        return len(self._users)

    def get(self, user_id: str, id: str) -> Notification | None:
        found = self._find(user_id, id)
        return copy.deepcopy(found) if found else None

    def list(
        self, user_id: str, *, filter: str = "all", before: str | None = None, limit: int = 20
    ) -> dict[str, Any]:
        """A page of notifications, the newest first: ``{"data": [...], "next": id or None}``.

        ``next`` is the ``before`` of the older page.
        """
        limit = min(max(int(limit), 1), 100)
        items = self._users.get(user_id, [])[::-1]
        if before is not None:
            items = _older(items, before)
        items = [n for n in items if FILTERS[filter](n)]
        data = [copy.deepcopy(n) for n in items[:limit]]
        return {"data": data, "next": data[-1]["id"] if len(items) > limit else None}

    def update(self, user_id: str, id: str, changes: dict[str, Any]) -> Notification | None:
        """Changes ``readAt``, ``seenAt`` or ``archivedAt``. None when the user has no such notification."""
        found = self._find(user_id, id)
        if not found:
            return None
        for key in ("readAt", "seenAt", "archivedAt"):
            if key in changes:
                found["attributes"][key] = changes[key]
        return copy.deepcopy(found)

    def mark_all_read(self, user_id: str, at: str) -> list[Notification]:
        """Sets ``readAt`` on each unread notification, and gives the ones that changed."""
        changed = [n for n in self._users.get(user_id, []) if _unread(n)]
        for notification in changed:
            notification["attributes"]["readAt"] = at
        return [copy.deepcopy(n) for n in changed]

    def unread_count(self, user_id: str) -> int:
        return sum(1 for n in self._users.get(user_id, []) if _unread(n))

    def _find(self, user_id: str, id: str) -> Notification | None:
        return next((n for n in self._users.get(user_id, []) if n["id"] == id), None)
