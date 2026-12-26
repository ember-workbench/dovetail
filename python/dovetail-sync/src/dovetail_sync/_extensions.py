"""What the modules add to a server: the room guards and the snapshot providers. Internal."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Any

from .session import Message, Session, call


class Extensions:
    """The guards and the snapshot providers of one server.

    ``report`` gets the error of a provider that fails. ``limits``: the limits of the server.
    """

    def __init__(self, limits: dict[str, int], report: Callable[[Exception], Awaitable[None]]) -> None:
        self._limits = limits
        self._report = report
        self._guards: list[Callable[[Any, str, str], Any]] = []
        self._providers: list[Callable[[str, Any], Any]] = []

    def add_guard(self, rule: Callable[[Any, str, str], Any]) -> Callable[[], None]:
        return _add(self._guards, rule)

    def add_provider(self, provider: Callable[[str, Any], Any]) -> Callable[[], None]:
        return _add(self._providers, provider)

    async def guarded(self, user: Any, room: str, action: str) -> bool | None:
        """The answer of the first guard that knows the room. None when no guard knows it."""
        for rule in list(self._guards):
            decided = await call(rule, user, room, action)
            if decided is not None:
                return decided is True
        return None

    async def send_snapshot(self, session: Session, room: str, cursor: str) -> None:
        """The state of the room now, for a member that has no cursor to replay from."""
        if not self._providers:
            return
        # A second join of the same room during the read uses the queue of the first one.
        mine = room not in session.held
        if mine:
            session.held[room] = []
        try:
            ops = await self._snapshot(room, session.user)
        finally:
            waiting = session.held.pop(room, []) if mine else []
        for message in [*feed_messages(room, cursor, ops, self._limits["max_ops"]), *waiting]:
            session.send_now(message)

    async def _snapshot(self, room: str, user: Any) -> list[dict[str, Any]]:
        """The ops of each provider. A provider that fails does not stop the others."""
        ops: list[dict[str, Any]] = []
        for provider in list(self._providers):
            try:
                documents = await call(provider, room, user)
                ops.extend({"op": "upsert", "document": document} for document in documents or [])
            except Exception as error:
                await self._report(error)
        return ops


def feed_messages(room: str, cursor: str, ops: list[dict[str, Any]], size: int) -> list[Message]:
    """The ops in feed messages of ``size`` ops at most, each one with the same cursor."""
    return [
        {"type": "feed", "room": room, "cursor": cursor, "ops": ops[start : start + size]}
        for start in range(0, len(ops), size)
    ]


def _add(added: list[Any], one: Any) -> Callable[[], None]:
    """Adds a guard or a provider. Gives the function that removes it."""
    added.append(one)

    def remove() -> None:
        if one in added:
            added.remove(one)

    return remove
