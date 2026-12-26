"""The Django cache of the settings, and the store of the resources of the rooms in it. Internal."""

from __future__ import annotations

import builtins
import hashlib
import time
from typing import Any

from asgiref.sync import sync_to_async

Resource = dict[str, Any]


def cache_of(cache: Any) -> Any:
    """``cache``, or the cache of ``DOVETAIL["CACHE"]`` for None."""
    if cache is not None:
        return cache
    from django.core.cache import caches

    from .conf import options

    return caches[options().get("CACHE", "default")]


class RoomResources:
    """The resources of the rooms in a Django cache, as the jobs and the AI responses.

    Each resource is one cache entry, with its rooms and its end. The list of the ids of a room
    is one more entry. A class says ``entry`` (the name of the resource in its cache entry), and
    ``one_prefix`` and ``room_prefix`` (the start of the two cache keys).
    """

    entry: str
    one_prefix: str
    room_prefix: str

    def __init__(self, cache: Any, expires_in: int) -> None:
        self._cache = cache_of(cache)
        self._expires_in = expires_in

    async def save(self, resource: Resource, rooms: builtins.list[str], expires_at: float | None) -> None:
        await sync_to_async(self._save, thread_sensitive=False)(resource, rooms, expires_at)

    async def load(self, id: str) -> tuple[Resource, builtins.list[str]] | None:
        found = await sync_to_async(self._cache.get, thread_sensitive=False)(self._key(id))
        return (found[self.entry], found["rooms"]) if found else None

    async def list(self, room: str, now: float) -> builtins.list[Resource]:
        return await sync_to_async(self._list, thread_sensitive=False)(room, now)

    def _save(self, resource: Resource, rooms: builtins.list[str], expires_at: float | None) -> None:
        life = self._expires_in if expires_at is None else max(expires_at - time.time(), 1)
        found = {self.entry: resource, "rooms": rooms, "expires_at": expires_at}
        self._cache.set(self._key(resource["id"]), found, life)
        for name in rooms:
            ids = self._cache.get(self._index(name)) or []
            if resource["id"] not in ids:
                self._cache.set(self._index(name), [*ids, resource["id"]], self._expires_in)

    def _list(self, room: str, now: float) -> builtins.list[Resource]:
        ids, entries = self._entries(room)
        for id in [id for id, found in entries.items() if _is_old(found, now)]:
            self._cache.delete(self._key(id))
            del entries[id]
        live = [id for id in ids if id in entries]
        if len(live) < len(ids):
            self._cache.set(self._index(room), live, self._expires_in)
        return [entries[id][self.entry] for id in live]

    def _entries(self, room: str) -> tuple[builtins.list[str], dict[str, dict[str, Any]]]:
        """The ids of a room, and the cache entry of each id that has one."""
        ids = self._cache.get(self._index(room)) or []
        found = self._cache.get_many([self._key(id) for id in ids]) if ids else {}
        return ids, {id: found[self._key(id)] for id in ids if self._key(id) in found}

    def _key(self, id: str) -> str:
        return self.one_prefix + digest(id)

    def _index(self, room: str) -> str:
        return self.room_prefix + digest(room)


def digest(name: str) -> str:
    """The part of a cache key for an id or a room name, which can have characters that a cache refuses."""
    return hashlib.sha256(name.encode("utf-8", "surrogatepass")).hexdigest()[:40]


def _is_old(found: dict[str, Any], now: float) -> bool:
    return found["expires_at"] is not None and found["expires_at"] <= now
