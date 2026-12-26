"""The store feed of each room in a Django cache."""

from __future__ import annotations

import hashlib
import time
from collections.abc import Callable
from typing import Any

from asgiref.sync import sync_to_async


class CacheFeedLog:
    """The store feed of each room in a Django cache, so each process gives the same cursors.

    The cache must be one that the processes share, with an atomic ``incr`` (Redis, Memcached).
    The cursors are ``c<n>``. The first cursor of a room comes from the clock (in microseconds),
    so a cleared cache never gives an old cursor again.
    """

    def __init__(
        self,
        cache: Any = None,
        *,
        history: int = 1000,
        expires_in: int = 86_400,
        clock: Callable[[], float] = time.time,
    ) -> None:
        if cache is None:
            from django.core.cache import caches

            from .conf import options

            cache = caches[options().get("CACHE", "default")]
        self._cache = cache
        self._history = history
        self._expires_in = expires_in
        self._clock = clock

    def key(self, room: str, part: Any) -> str:
        """The cache key of a part of a room. A room name can have characters that a cache refuses."""
        return (
            f"dovetail:feed:{hashlib.sha256(room.encode('utf-8', 'surrogatepass')).hexdigest()[:40]}:{part}"
        )

    async def append(self, room: str, ops: list[dict[str, Any]]) -> str:
        """Adds ops, and gives the cursor after them."""
        return await sync_to_async(self._append, thread_sensitive=False)(room, ops)

    async def cursor(self, room: str) -> str:
        return f"c{await sync_to_async(self._last, thread_sensitive=False)(room)}"

    async def since(self, room: str, seq: int) -> list[tuple[int, dict[str, Any]]] | None:
        """The entries ``(seq, op)`` after ``seq``, or None when the cache does not have each of them.

        That is: the cursor is older than the history, an entry expired, or the cursor comes from
        before a clear of the cache. Then the join gets ``reset``.
        """
        return await sync_to_async(self._since, thread_sensitive=False)(room, seq)

    def _append(self, room: str, ops: list[dict[str, Any]]) -> str:
        counter = self.key(room, "seq")
        # The counter and the base live longer than the entries, and each append renews them.
        life = self._expires_in * 2
        try:
            last = self._cache.incr(counter, len(ops))
        except ValueError:
            # The first op of a room (or the first after a clear of the cache) starts at the clock.
            base = int(self._clock() * 1_000_000)
            self._cache.add(self.key(room, "base"), base, life)
            self._cache.add(counter, base, life)
            last = self._cache.incr(counter, len(ops))
        first = last - len(ops) + 1
        self._cache.set_many(
            {self.key(room, first + index): op for index, op in enumerate(ops)}, self._expires_in
        )
        self._cache.touch(counter, life)
        self._cache.touch(self.key(room, "base"), life)
        return f"c{last}"

    def _last(self, room: str) -> int:
        return int(self._cache.get(self.key(room, "seq")) or 0)

    def _since(self, room: str, seq: int) -> list[tuple[int, dict[str, Any]]] | None:
        upto = self._last(room)
        base = int(self._cache.get(self.key(room, "base")) or 0)
        if seq > upto or (seq < base and seq != 0):
            return None
        start = max(seq, base) + 1
        if upto - start + 1 > self._history:
            return None
        return self._entries(room, range(start, upto + 1))

    def _entries(self, room: str, seqs: range) -> list[tuple[int, dict[str, Any]]] | None:
        """The entries of ``seqs``, or None when one of them is not in the cache."""
        if not seqs:
            return []
        keys = {self.key(room, at): at for at in seqs}
        found = self._cache.get_many(list(keys))
        if len(found) < len(keys):
            return None
        return sorted((keys[name], op) for name, op in found.items())
