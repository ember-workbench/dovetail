"""The helpers of the tests: a wire in memory, and a wait for the writer tasks."""

from __future__ import annotations

import asyncio
import json
from typing import Any


class Wire:
    """A wire in memory: it keeps each frame that the server sends, and the close."""

    def __init__(self) -> None:
        self.frames: list[dict[str, Any]] = []
        self.closed: tuple[int, str] | None = None
        # Each send and each close, in order.
        self.log: list[Any] = []

    async def send_text(self, text: str) -> None:
        frame = json.loads(text)
        self.frames.append(frame)
        self.log.append(frame)

    async def close(self, code: int, reason: str) -> None:
        self.closed = (code, reason)
        self.log.append(("close", code, reason))

    def next(self) -> dict[str, Any]:
        return self.frames.pop(0)


async def settle() -> None:
    """Lets the writer task of each session send the frames that wait."""
    for _ in range(20):
        await asyncio.sleep(0)


async def send(session: Any, message: dict[str, Any]) -> None:
    """Gives one message to the session as a frame, then waits for the frames that it sends."""
    await session.receive(json.dumps(message))
    await settle()
