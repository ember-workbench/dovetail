"""Record locks: one user edits a record at a time.

A lock is a ``record-lock`` resource in the store feed, so the members of the lock room see who
edits the record on each transport. A client asks for the lock with an HTTP request (the
``/locks`` route of ``DovetailASGI``). A lock ends by itself when its holder does not renew it,
so a closed tab does not keep a record locked.

::

    keeper = Keeper(server)
    app = DovetailASGI(server, locks=keeper)
    # In the view that saves a note:
    if not await keeper.held_by({"type": "note", "id": note_id}, user): ...
"""

from __future__ import annotations

import contextlib
import copy
import datetime
import json
import re
import time
from collections.abc import Callable, Iterator
from typing import Any

from .server import call, user_id_of

TYPE = "record-lock"
ACTIONS = ("acquire", "release", "take-over")
MAX_BODY = 4096

Lock = dict[str, Any]

_ROOM = re.compile(r"lock:([^:]+):(.+)", re.DOTALL)
_TITLES = {400: "Bad request", 401: "Unauthorized", 403: "Forbidden", 405: "Method not allowed"}
_TITLES[413] = "Content too large"


def identifier(target: Any) -> dict[str, str]:
    """``{"type": ..., "id": ...}`` with strings. A lock needs the two."""
    ref = {"type": str(target.get("type") or ""), "id": str(target.get("id") or "")}
    if not ref["type"] or not ref["id"]:
        raise ValueError("dovetail: a lock needs a type and an id")
    return ref


def lock_id(target: Any) -> str:
    """The id of the lock of a record: ``<type>:<id>``."""
    ref = identifier(target)
    return f"{ref['type']}:{ref['id']}"


def room(target: Any) -> str:
    """The room of the lock of one record."""
    return f"lock:{lock_id(target)}"


def holder_of(lock: Lock | None) -> str | None:
    return lock["relationships"]["holder"]["data"]["id"] if lock else None


def expires(lock: Lock) -> float:
    """The end of a lock, in seconds."""
    text = lock["attributes"]["expiresAt"].replace("Z", "+00:00")
    return datetime.datetime.fromisoformat(text).timestamp()


def is_live(lock: Lock | None, now: float) -> bool:
    return lock is not None and expires(lock) > now


class MemoryLockStore:
    """The locks in the memory of one process. For one process, and for tests.

    With more than one process, give each keeper a store that the processes share, with these
    three methods, and make ``take`` atomic. Each method can be a coroutine function.
    """

    def __init__(self) -> None:
        self._locks: dict[str, Lock] = {}

    def take(self, lock: Lock, now: float, force: bool) -> Lock:
        """Stores ``lock`` when the record has no lock, when the time of its lock ended, when the
        holder is the same, or when ``force`` is true. For the same holder, the stored lock keeps
        the ``acquiredAt`` of the old one. Gives the lock that the record has after the call.
        """
        held = self.get(lock["id"], now)
        same = holder_of(held) == holder_of(lock)
        if held and not same and not force:
            return held
        lock = copy.deepcopy(lock)
        if held and same:
            lock["attributes"]["acquiredAt"] = held["attributes"]["acquiredAt"]
        self._locks[lock["id"]] = lock
        return copy.deepcopy(lock)

    def get(self, id: str, now: float) -> Lock | None:
        """The lock of a record, or None when it has none or its time ended."""
        if not is_live(self._locks.get(id), now):
            self._locks.pop(id, None)
            return None
        return copy.deepcopy(self._locks[id])

    def drop(self, id: str, holder: str, now: float) -> bool:
        """Removes the lock when ``holder`` has it. True when it removed one."""
        if holder_of(self.get(id, now)) != holder:
            return False
        del self._locks[id]
        return True


class Keeper:
    """Keeps the record locks of a Dovetail server.

    ``ttl``: the seconds that a lock lasts with no renew. ``can_take_over``: a function that gets
    ``(user, lock)`` and says if the user can take the lock from its holder with the
    ``take-over`` action of the HTTP endpoint (default: no user can). ``holder_name``: a function
    that gives the name of a user (default: its ``name``). ``otel``: the OpenTelemetry API, an
    object with ``trace`` and ``propagate`` (default: the ``opentelemetry`` package, when the app
    has it; None for no traces).
    """

    def __init__(
        self,
        server: Any,
        *,
        store: Any = None,
        clock: Callable[[], float] = time.time,
        ttl: float = 30,
        can_take_over: Callable[[Any, Lock | None], Any] | None = None,
        holder_name: Callable[[Any], str | None] | None = None,
        otel: Any = "default",
    ) -> None:
        self.server = server
        self._store = store or MemoryLockStore()
        self._clock = clock
        self._ttl = ttl
        self._can_take_over = can_take_over
        self._holder_name = holder_name or _name_of
        self._otel = _opentelemetry() if otel == "default" else otel
        self._stop = server.snapshot(self._snapshot)

    async def acquire(self, target: Any, user: Any) -> dict[str, Any]:
        """Takes the lock of a record for ``user``, or renews it.

        Gives ``{"ok": ..., "lock": ...}``: with ``ok`` false, ``lock`` is the lock of the other
        user.
        """
        return await self._take("acquire", target, user, False)

    async def take_over(self, target: Any, user: Any) -> dict[str, Any]:
        """Takes the lock for ``user``, also from another holder. It does not ask ``can_take_over``."""
        return await self._take("take-over", target, user, True)

    async def release(self, target: Any, user: Any) -> bool:
        """Gives the lock back. False when ``user`` does not have it."""
        ref = identifier(target)
        id = lock_id(ref)
        with self._span("release", id) as outcome:
            dropped = await call(self._store.drop, id, user_id_of(user), self._clock())
            if dropped:
                await self.server.remove(room(ref), {"type": TYPE, "id": id})
            outcome("released" if dropped else "not-held")
            return bool(dropped)

    async def get(self, target: Any) -> Lock | None:
        """The lock of a record now, or None."""
        now = self._clock()
        return _sent(await call(self._store.get, lock_id(target), now), now)

    async def held_by(self, target: Any, user: Any) -> bool:
        """True when ``user`` has the lock of the record. Check it before you write the record."""
        held = await call(self._store.get, lock_id(target), self._clock())
        return holder_of(held) == user_id_of(user)

    async def can_take_over(self, target: Any, user: Any) -> bool:
        """True when the host lets ``user`` take the lock of the record over."""
        if self._can_take_over is None:
            return False
        return (await call(self._can_take_over, user, await self.get(target))) is True

    async def handle(self, method: str, authorization: str, body: bytes) -> tuple[int, dict[str, Any]]:
        """One request of the HTTP endpoint. Gives the status and the JSON:API body.

        ``POST`` with ``{"action": "acquire" | "release" | "take-over", "target": {"type", "id"}}``
        and ``Authorization: Bearer <token>``. The user must be able to write to the lock room.
        """
        if method != "POST":
            return _refuse(405)
        token = authorization[7:] if authorization.startswith("Bearer ") else None
        user = await self.server.authenticate(token)
        if user is None:
            return _refuse(401)
        if len(body) > MAX_BODY:
            return _refuse(413)
        asked = _request(body)
        if asked is None:
            return _refuse(400)
        action, target = asked
        if not await self.server.allows(user, room(target), "write"):
            return _refuse(403)
        if action == "release":
            if await self.release(target, user):
                return 200, {"data": None}
            held = await self.get(target)
            return _locked(held) if held else (200, {"data": None})
        if action == "take-over" and not await self.can_take_over(target, user):
            return _refuse(403)
        take = self.acquire if action == "acquire" else self.take_over
        result = await take(target, user)
        return (200, {"data": result["lock"]}) if result["ok"] else _locked(result["lock"])

    def stop(self) -> None:
        """Removes the snapshot provider."""
        self._stop()

    async def _take(self, action: str, target: Any, user: Any, force: bool) -> dict[str, Any]:
        ref = identifier(target)
        id = lock_id(ref)
        with self._span(action, id) as outcome:
            now = self._clock()
            holder = user_id_of(user)
            before = await call(self._store.get, id, now) if force else None
            wanted: Lock = {
                "type": TYPE,
                "id": id,
                "attributes": {
                    "acquiredAt": _timestamp(now),
                    "expiresAt": _timestamp(now + self._ttl),
                    "ttl": round(self._ttl * 1000),
                    "holderName": self._holder_name(user),
                    "traceparent": self._active_trace(),
                },
                "relationships": {
                    "holder": {"data": {"type": "user", "id": holder}},
                    "target": {"data": ref},
                },
            }
            lock = _sent(await call(self._store.take, wanted, now, force), now)
            assert lock is not None
            if holder_of(lock) != holder:
                outcome("locked")
                return {"ok": False, "lock": lock}
            # A copy, because the feed log of the server keeps the document.
            await self.server.publish(room(ref), {"data": copy.deepcopy(lock)})
            if before and holder_of(before) != holder:
                outcome("taken")
            elif lock["attributes"]["acquiredAt"] != wanted["attributes"]["acquiredAt"]:
                outcome("renewed")
            else:
                outcome("acquired")
            return {"ok": True, "lock": lock}

    async def _snapshot(self, name: str, user: Any) -> list[dict[str, Any]] | None:
        match = _ROOM.fullmatch(name)
        if not match:
            return None
        lock = await self.get({"type": match[1], "id": match[2]})
        return [{"data": lock}] if lock else None

    @contextlib.contextmanager
    def _span(self, action: str, id: str) -> Iterator[Callable[[str], None]]:
        """A span for an action. The block gives the outcome to the function that it gets."""
        if not self._otel:
            yield lambda outcome: None
            return
        tracer = self._otel.trace.get_tracer("dovetail")
        # The span records an error that goes through it, and sets its status.
        with tracer.start_as_current_span(f"lock {action}", attributes={"dovetail.lock.id": id}) as span:
            yield lambda outcome: span.set_attribute("dovetail.lock.outcome", outcome)

    def _active_trace(self) -> str | None:
        if not self._otel:
            return None
        carrier: dict[str, str] = {}
        self._otel.propagate.inject(carrier)
        return carrier.get("traceparent")


def _name_of(user: Any) -> str | None:
    name = user.get("name") if isinstance(user, dict) else getattr(user, "name", None)
    return None if name is None else str(name)


def _sent(lock: Lock | None, now: float) -> Lock | None:
    """The lock as it goes out: ``ttl`` is the time that is left now, in ms."""
    if lock is None:
        return None
    left = max(0, round((expires(lock) - now) * 1000))
    return {**lock, "attributes": {**lock["attributes"], "ttl": left}}


def _request(body: bytes) -> tuple[str, dict[str, str]] | None:
    """The action and the target of a body, or None when it is not valid.

    A type has no colon, so the lock id is clear.
    """
    try:
        asked = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return None
    if not isinstance(asked, dict) or asked.get("action") not in ACTIONS:
        return None
    target = asked.get("target")
    if not isinstance(target, dict):
        return None
    type, id = target.get("type"), target.get("id")
    if not isinstance(type, str) or not isinstance(id, str) or not type or not id:
        return None
    if ":" in type or len(type) + len(id) > 512:
        return None
    return asked["action"], {"type": type, "id": id}


def _refuse(status: int) -> tuple[int, dict[str, Any]]:
    return status, {"errors": [{"status": str(status), "title": _TITLES[status]}]}


def _locked(lock: Lock) -> tuple[int, dict[str, Any]]:
    error = {"status": "409", "code": "locked", "title": "Another user has the lock"}
    return 409, {"errors": [error], "meta": {"lock": lock}}


def _opentelemetry() -> Any:
    try:
        from opentelemetry import propagate, trace
    except ImportError:
        return None
    import types

    return types.SimpleNamespace(propagate=propagate, trace=trace)


def _timestamp(seconds: float) -> str:
    at = datetime.datetime.fromtimestamp(seconds, datetime.UTC)
    return at.isoformat(timespec="milliseconds").replace("+00:00", "Z")
