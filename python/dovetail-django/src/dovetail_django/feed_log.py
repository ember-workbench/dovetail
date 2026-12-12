"""The store feed of each room, in the Django cache."""

from __future__ import annotations

import hashlib
import math
import time
from collections.abc import Callable
from fractions import Fraction
from typing import Any

from django.core.cache import BaseCache, caches

__all__ = ["ATOMIC_BACKENDS", "CacheFeedLog", "atomic"]

# The cache backends with an `incr` that is atomic between processes.
ATOMIC_BACKENDS = (
    "django.core.cache.backends.redis.RedisCache",
    "django.core.cache.backends.memcached.PyMemcacheCache",
    "django.core.cache.backends.memcached.PyLibMCCache",
    "django_redis.cache.RedisCache",
)


def atomic(log: CacheFeedLog, alias: str | None) -> str | None:
    """A warning when the cache of the log has no `incr` that is atomic between processes."""
    from django.conf import settings

    if alias is None:
        backend = f"{type(log.cache).__module__}.{type(log.cache).__name__}"
    else:
        backend = str(settings.CACHES.get(alias, {}).get("BACKEND", ""))
    if backend in ATOMIC_BACKENDS:
        return None
    name = backend.rsplit(".", 1)[-1]
    return (
        f"dovetail: the cache of the store feed ({name}) has no incr that is atomic between "
        "processes, so two processes can give the same cursor. Use Redis or Memcached for it "
        "(the DOVETAIL key CACHE), or give another FEED_LOG."
    )


class CacheFeedLog:
    """The store feed of each room in a Django cache, so each process gives the same cursors.

    The cache must have an `incr` that is atomic between processes: Redis or Memcached. The
    cursors are `c<n>`. The first cursor of a room comes from the clock (in microseconds), so a
    cleared cache never gives an old cursor again (R11). The keys hold a hash of the room, so
    each key is short and has no space, as Memcached needs. `cache` is a cache or the alias of
    one (default `"default"`). The clock gives the time in seconds, as `time.time`.
    """

    def __init__(
        self,
        cache: BaseCache | str = "default",
        *,
        history: int = 1000,
        expires_in: int = 86_400,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self._cache_value = cache
        self.history = history
        self.expires_in = expires_in
        self._clock = clock

    @property
    def cache(self) -> BaseCache:
        """The cache. An alias resolves on each use, as `caches` gives one cache for each thread."""
        return caches[self._cache_value] if isinstance(self._cache_value, str) else self._cache_value

    def append(self, room: str, ops: list[Any]) -> str:
        """Adds ops, and gives the cursor after them."""
        if not ops:
            return self.cursor(room)
        cache = self.cache
        if self._last(room) == 0:
            self._start(room)
        seq = 0
        for op in ops:
            seq = self._next(room)
            cache.set(self.key(room, seq), op, self.expires_in)
        return f"c{seq}"

    def cursor(self, room: str) -> str:
        return f"c{self._last(room)}"

    def since(self, room: str, seq: int) -> list[tuple[int, Any]] | None:
        """The entries `(seq, op)` after `seq`, or None when the cache does not have each of them.

        The cursor is older than the history, an entry expired, or the cursor comes from before a
        clear of the cache. Then the join gets `reset`.
        """
        upto = self._last(room)
        base = _to_int(self.cache.get(self.key(room, "base")))
        if seq > upto or (seq < base and seq != 0):
            return None
        start = max(seq, base) + 1
        if upto - start + 1 > self.history:
            return None
        if start > upto:
            return []
        keys = {self.key(room, at): at for at in range(start, upto + 1)}
        found = self.cache.get_many(list(keys))
        if len(found) < len(keys):
            return None
        return sorted(((keys[name], op) for name, op in found.items()), key=lambda entry: entry[0])

    def key(self, room: str, part: int | str) -> str:
        """The cache key of a part of the feed of a room."""
        digest = hashlib.sha256(room.encode("utf-8", "surrogatepass")).hexdigest()[:40]
        return f"dovetail:feed:{digest}:{part}"

    def _start(self, room: str) -> None:
        # The first op of a room (or the first after a clear of the cache) starts at the clock.
        # Fraction keeps the exact value of the clock, as the Rational of Ruby does.
        base = math.floor(Fraction(self._clock()) * 1_000_000)
        self.cache.add(self.key(room, "base"), base, None)
        self.cache.add(self.key(room, "seq"), base, None)

    def _next(self, room: str) -> int:
        try:
            return int(self.cache.incr(self.key(room, "seq")))
        except ValueError:
            # The counter expired or the cache lost it after the check: start again at the clock.
            self._start(room)
            return int(self.cache.incr(self.key(room, "seq")))

    def _last(self, room: str) -> int:
        return _to_int(self.cache.get(self.key(room, "seq")))


def _to_int(value: Any) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0
