"""The Socket.IO endpoint (ADR 0032), on python-socketio.

Each protocol frame is the string argument of a ``frame`` event, both ways. Socket.IO has no
close codes, so a ``close`` event carries the code and the reason before a disconnect.
"""

from __future__ import annotations

import asyncio
import contextlib
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from .asgi import ASGIApp, Connection, Hub


def socketio_app(hub: Hub, path: str, options: dict[str, Any]) -> ASGIApp:
    """The ASGI app of the Socket.IO endpoint at ``path``."""
    try:
        import socketio
    except ImportError as error:
        raise ImportError(
            "dovetail: the Socket.IO endpoint needs python-socketio. Install dovetail-sync[socketio], "
            "or give socketio=False."
        ) from error

    sio = socketio.AsyncServer(
        ping_interval=hub.limits["ping_ms"] / 1000,
        **options,
        async_mode="asgi",
        # The events of one client run one at a time, in order.
        async_handlers=False,
        # Engine.IO refuses a larger packet, so a frame over the limit closes the connection.
        max_http_buffer_size=hub.limits["max_message_bytes"],
    )
    connections: dict[str, tuple[Connection, asyncio.Task[None]]] = {}

    async def write(sid: str, connection: Connection) -> None:
        while True:
            kind, first, second = await connection.queue.get()
            if kind == "close":
                with contextlib.suppress(Exception):
                    await sio.emit("close", {"code": first, "reason": second}, to=sid)
                    await sio.disconnect(sid)
                return
            await sio.emit("frame", first, to=sid)
            connection.sent(first)

    @sio.event
    async def connect(sid: str, environ: dict[str, Any], auth: Any = None) -> None:
        if hub.full:
            raise socketio.exceptions.ConnectionRefusedError("too many connections")
        connection = hub.open()
        connections[sid] = (connection, hub.spawn(write(sid, connection)))

    @sio.on("frame")
    async def frame(sid: str, data: Any = None) -> None:
        found = connections.get(sid)
        if found and found[0].session:
            # A frame that is not a string is not JSON text, so it gets an ``invalid-message`` error.
            await found[0].session.receive(data if isinstance(data, str) else "")

    @sio.event
    async def disconnect(sid: str, *reason: Any) -> None:
        found = connections.pop(sid, None)
        if not found:
            return
        connection, writer = found
        await hub.close(connection)
        if not connection.closing:
            writer.cancel()

    return socketio.ASGIApp(sio, socketio_path=path.lstrip("/"))
