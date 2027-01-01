"""The sessions of the server: one for each connection, and the members of each room.

``dovetail_sync.server`` gives these names too.
"""

from __future__ import annotations

import asyncio
import inspect
import json
import uuid
from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Any, Protocol

from . import protocol

if TYPE_CHECKING:
    from .server import Server

Message = dict[str, Any]


async def call(function: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
    """Calls a hook or a store method that is a plain function or a coroutine function."""
    result = function(*args, **kwargs)
    return await result if inspect.isawaitable(result) else result


class Sink(Protocol):
    """The wire of one session. Its two methods do not block: a sink keeps the frames that wait."""

    def send_text(self, text: str) -> None: ...

    def close(self, code: int, reason: str) -> None: ...


class Refusal(Exception):
    """A refusal that goes to the client as an ``error`` message."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


class LocalFanout:
    """The members of each room in this process.

    A Django app with more than one process uses the fanout of ``dovetail_django``, so that a
    broadcast reaches the members in each process.
    """

    def __init__(self) -> None:
        self._rooms: dict[str, dict[str, Session]] = {}

    async def join(self, session: Session, room: str, ready: Callable[[], Awaitable[None]]) -> None:
        """Adds the session to the room, then calls ``ready``.

        Another fanout can call ``ready`` later, when the session gets the broadcasts of the room.
        The server sends the ack of the join in ``ready``.
        """
        self._rooms.setdefault(room, {})[session.id] = session
        await ready()

    async def leave(self, session: Session, room: str) -> None:
        members = self._rooms.get(room)
        if not members:
            return
        members.pop(session.id, None)
        if not members:
            del self._rooms[room]

    def __len__(self) -> int:
        """The rooms with members."""
        return len(self._rooms)

    async def deliver(self, room: str, message: Message, exclude: str | None = None) -> None:
        """Sends a message to each member of the room, but not to the session ``exclude``."""
        for member in list(self._rooms.get(room, {}).values()):
            if member.id != exclude:
                member.send_message(message)


class Session:
    """The server end of one connection."""

    def __init__(self, server: Server, sink: Sink) -> None:
        self._server = server
        self.sink = sink
        self.id = f"s-{uuid.uuid4()}"
        self.rooms: set[str] = set()
        self.user: Any = None
        self.version: int | None = None
        self._lock = asyncio.Lock()
        self._open = True
        # The feed messages of each room whose snapshot the server reads now. They go out after
        # the snapshot, so a change that comes during the read is not lost under the older one.
        self.held: dict[str, list[Message]] = {}

    @property
    def is_open(self) -> bool:
        return self._open

    async def receive(self, text: Any) -> None:
        """Gives one frame from the wire. The frames of one session run one at a time."""
        async with self._lock:
            if self._open:
                await self._server.handle(self, text)

    async def closed(self) -> None:
        """Tells the session that the wire closed.

        It waits for the frame in work, so a join that waits for a hook cannot add the closed
        session to a room after the leave.
        """
        async with self._lock:
            await self._end()

    def send_message(self, message: Message) -> None:
        waiting = self.held.get(message.get("room", "")) if message.get("type") == "feed" else None
        if waiting is not None:
            waiting.append(message)
        else:
            self.send_now(message)

    def send_frame(self, text: str) -> None:
        """Sends a message that a fanout has as text, as ``send_message`` does."""
        if self.held:
            self.send_message(json.loads(text))
        elif self._open:
            self.sink.send_text(text)

    def send_now(self, message: Message) -> None:
        if self._open:
            self.sink.send_text(protocol.encode(message))

    async def close(self, code: int, reason: str) -> None:
        """Closes the wire and ends the session. The server calls it in the work of a frame."""
        self.sink.close(code, reason)
        await self._end()

    async def close_without_hello(self, code: int = 1008, reason: str = "no hello") -> None:
        """Closes a session that sent no ``hello`` yet. A transport calls it after its timeout."""
        async with self._lock:
            if self._open and self.version is None:
                await self.close(code, reason)

    async def _end(self) -> None:
        if not self._open:
            return
        self._open = False
        await self._server.drop(self)
