"""The stored updates of the documents, with the two hooks for them. The server does not read them."""

from __future__ import annotations

import base64
from collections.abc import Awaitable, Callable, Iterable
from typing import Any

from .session import Refusal, Session, call
from .stores import MemoryDocPersistence, TooLarge


class DocStore:
    """The doc persistence of a server, with ``merge_updates`` and ``validate_update``."""

    def __init__(
        self,
        docs: Any,
        *,
        merge: Callable[[list[bytes]], Any] | None,
        validate: Callable[[bytes, dict[str, Any]], Any] | None,
        report: Callable[[Exception], Awaitable[None]],
    ) -> None:
        self._docs = docs if docs is not None else MemoryDocPersistence()
        self._merge = merge
        self._validate = validate
        self._report = report

    async def append(self, session: Session, room: str, doc: str, update: str) -> None:
        """Stores an update of a session. Raises a ``Refusal`` for one that is not valid or too large."""
        if self._validate:
            context = {"user": session.user, "session": session.id, "room": room, "doc": doc}
            if not await self._valid(self._validate, update, context):
                raise Refusal("invalid-message", "The update is not valid.")
        try:
            await call(self._docs.append, room, doc, update)
        except TooLarge as error:
            raise Refusal("too-large", str(error)) from error

    async def _valid(self, validate: Callable[..., Any], update: str, context: dict[str, Any]) -> bool:
        try:
            return (await call(validate, base64.b64decode(update), context)) is True
        except Exception as error:
            await self._report(error)
            return False

    async def load(self, room: str, doc: str) -> list[str]:
        """The updates that give the document: one empty update for a new document."""
        loaded: Iterable[str] = await call(self._docs.load, room, doc)
        updates = list(loaded)
        if len(updates) > 1 and self._merge:
            try:
                merged = await call(self._merge, [base64.b64decode(update) for update in updates])
                return [base64.b64encode(merged).decode("ascii")]
            except Exception as error:
                # One bad stored update must not make the doc unloadable: send them one by one.
                await self._report(error)
        return updates or [""]
