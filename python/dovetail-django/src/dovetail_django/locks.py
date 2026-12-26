"""Record locks for Django: one user edits a record at a time.

::

    from dovetail_django import locks

    def update(request, pk):
        note = Note.objects.get(pk=pk)
        locks.require(note, request.user)  # raises locks.Locked: answer 423
        ...

The browser asks for the lock at ``POST /dovetail/locks`` (the ASGI app of
``dovetail_django.asgi`` serves it). The locks are in a Django cache, so each process sees the
same locks. A lock is a ``record-lock`` resource in the store feed, so the members of the lock
room see who edits the record on each transport.

The functions of this module are for sync code (a view, a Celery task, a command). Each has a
twin for async code: ``aacquire``, ``arelease``, ``atake_over``, ``aget``, ``aheld_by`` and
``arequire``.
"""

from __future__ import annotations

import hashlib
from typing import Any

from asgiref.sync import sync_to_async
from dovetail_sync.locks import ACTIONS, TYPE, Keeper, expires, holder_of, is_live, lock_id, room

from . import state
from .broadcast import identifier

__all__ = [
    "ACTIONS",
    "TYPE",
    "CacheLockStore",
    "Locked",
    "aacquire",
    "acquire",
    "aget",
    "aheld_by",
    "arelease",
    "arequire",
    "atake_over",
    "get",
    "held_by",
    "keeper",
    "lock_id",
    "release",
    "require",
    "room",
    "take_over",
]

Lock = dict[str, Any]

_SYNC = "dovetail: this function is for sync code. In async code, use its twin with the `a` prefix."


class Locked(Exception):
    """A user tried to write a record with no lock on it for that user.

    ``lock`` is the lock of the other user, or None when no user has the lock.
    """

    def __init__(self, lock: Lock | None) -> None:
        self.lock = lock
        if lock is None:
            text = "The record is not locked: no user has the lock"
        else:
            text = f"{lock['attributes']['holderName'] or 'Another user'} has the lock of this record"
        super().__init__(text)

    def as_json(self) -> dict[str, Any]:
        """A JSON:API error document, for the answer of a view (status 423)."""
        error = {"status": "423", "code": "locked", "title": str(self)}
        return {"errors": [error], "meta": {"lock": self.lock}}


class CacheLockStore:
    """The locks in a Django cache, so each process sees the same locks.

    The first user gets the lock with one atomic cache write (``add``), so two processes cannot
    give the lock of a free record to two users. Use a cache that the processes share (Redis,
    Memcached, the database). A renew and a take-over read and write in two steps.
    """

    def __init__(self, cache: Any = None) -> None:
        if cache is None:
            from django.core.cache import caches

            from .conf import options

            cache = caches[options().get("CACHE", "default")]
        self._cache = cache

    async def take(self, lock: Lock, now: float, force: bool) -> Lock:
        return await sync_to_async(self._take, thread_sensitive=False)(lock, now, force)

    async def get(self, id: str, now: float) -> Lock | None:
        return await sync_to_async(self._get, thread_sensitive=False)(id, now)

    async def drop(self, id: str, holder: str, now: float) -> bool:
        return await sync_to_async(self._drop, thread_sensitive=False)(id, holder, now)

    def _take(self, lock: Lock, now: float, force: bool) -> Lock:
        key = self._key(lock["id"])
        life = max(expires(lock) - now, 0.001)
        for _ in range(2):
            if self._cache.add(key, lock, life):
                return lock
            held = self._get(lock["id"], now)
            if held is None:
                continue  # Its time ended between the write and the read: try the write again.
            same = holder_of(held) == holder_of(lock)
            if not same and not force:
                return held
            if same:
                attributes = {**lock["attributes"], "acquiredAt": held["attributes"]["acquiredAt"]}
                lock = {**lock, "attributes": attributes}
            break
        self._cache.set(key, lock, life)
        return lock

    def _get(self, id: str, now: float) -> Lock | None:
        held = self._cache.get(self._key(id))
        if is_live(held, now):
            return held
        if held is not None:
            self._cache.delete(self._key(id))
        return None

    def _drop(self, id: str, holder: str, now: float) -> bool:
        if holder_of(self._get(id, now)) != holder:
            return False
        self._cache.delete(self._key(id))
        return True

    @staticmethod
    def _key(id: str) -> str:
        # A record id can have characters that a cache key refuses.
        return f"dovetail:lock:{hashlib.sha256(id.encode()).hexdigest()[:40]}"


def keeper() -> Keeper:
    """The lock keeper of this process (``dovetail_sync.locks.Keeper``).

    ``DOVETAIL["LOCKS"]`` has its options: ``STORE`` (an object, a class or a dotted path;
    default: ``CacheLockStore``), ``TTL`` (seconds, default 30), ``TAKE_OVER`` (a function or
    its dotted path: ``(user, lock)`` gives true when the user can take the lock from its holder)
    and ``HOLDER_NAME`` (a function or its dotted path: the name of a user).
    """
    built = state.built()
    if "locks" not in built:
        from .conf import _load, _object, options

        given = {key.lower(): value for key, value in (options().get("LOCKS") or {}).items()}
        store = _object(given.pop("store", None)) or CacheLockStore()
        arguments: dict[str, Any] = {}
        for setting, argument in (("take_over", "can_take_over"), ("holder_name", "holder_name")):
            hook = given.pop(setting, None)
            if hook is not None:
                arguments[argument] = _load(hook) if isinstance(hook, str) else hook
        built["locks"] = Keeper(state.module_server(), store=store, **arguments, **given)
    return built["locks"]


async def aacquire(target: Any, user: Any) -> dict[str, Any]:
    """Takes the lock of a record for ``user``, or renews it: ``{"ok": ..., "lock": ...}``."""
    return await keeper().acquire(identifier(target), user)


async def atake_over(target: Any, user: Any) -> dict[str, Any]:
    """Takes the lock for ``user``, also from another holder."""
    return await keeper().take_over(identifier(target), user)


async def arelease(target: Any, user: Any) -> bool:
    """Gives the lock back. False when ``user`` does not have it."""
    return await keeper().release(identifier(target), user)


async def aget(target: Any) -> Lock | None:
    """The lock of a record now, or None."""
    return await keeper().get(identifier(target))


async def aheld_by(target: Any, user: Any) -> bool:
    """True when ``user`` has the lock of the record."""
    return await keeper().held_by(identifier(target), user)


async def arequire(target: Any, user: Any) -> None:
    """Raises ``Locked`` unless ``user`` has the lock of the record. Call it before a write."""
    if not await aheld_by(target, user):
        raise Locked(await aget(target))


def acquire(target: Any, user: Any) -> dict[str, Any]:
    """Takes the lock of a record for ``user``, or renews it: ``{"ok": ..., "lock": ...}``."""
    return state.wait(_SYNC, aacquire, target, user)


def take_over(target: Any, user: Any) -> dict[str, Any]:
    """Takes the lock for ``user``, also from another holder."""
    return state.wait(_SYNC, atake_over, target, user)


def release(target: Any, user: Any) -> bool:
    """Gives the lock back. False when ``user`` does not have it."""
    return state.wait(_SYNC, arelease, target, user)


def get(target: Any) -> Lock | None:
    """The lock of a record now, or None."""
    return state.wait(_SYNC, aget, target)


def held_by(target: Any, user: Any) -> bool:
    """True when ``user`` has the lock of the record."""
    return state.wait(_SYNC, aheld_by, target, user)


def require(target: Any, user: Any) -> None:
    """Raises ``Locked`` unless ``user`` has the lock of the record. Call it before a write."""
    state.wait(_SYNC, arequire, target, user)
