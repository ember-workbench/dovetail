"""The Socket.IO transport: the adapter for a python-socketio `AsyncServer` (ADR 0032).

Install the extra: `pip install "dovetail-sync[socketio]"`::

    sio = socketio.AsyncServer(async_mode="asgi", max_http_buffer_size=3 * 1024 * 1024)
    detach = attach(server, sio)

Each frame is one event `dovetail` with one string argument, in both directions. Socket.IO has
no close codes, so before the server closes a socket, it sends the event `dovetail:close` with
`{"code": ..., "reason": ...}`. Then it disconnects the socket. Dovetail does not use the acks,
the rooms or the connection state recovery of Socket.IO.

This module does not import python-socketio. It uses only `on`, `emit`, `disconnect`,
`handlers` and `eio.max_http_buffer_size` of the server.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Any

from .server import Server, Session

__all__ = ["SocketIoSink", "attach", "min_buffer_size"]


def min_buffer_size(server: Server) -> int:
    """The smallest `max_http_buffer_size` that holds the largest frame of the server.

    Socket.IO encodes each event argument as JSON, so each `"` and `\\` of a frame takes two
    bytes in the packet.
    """
    return 2 * server.limits["max_message_bytes"] + 4096


class SocketIoSink:
    """The wire of one Socket.IO socket."""

    def __init__(self, sio: Any, sid: str, namespace: str, event: str, close_event: str) -> None:
        self.sid = sid
        self._sio = sio
        self._namespace = namespace
        self._event = event
        self._close_event = close_event

    async def send_text(self, text: str) -> None:
        await self._sio.emit(self._event, text, to=self.sid, namespace=self._namespace)

    async def close(self, code: int, reason: str) -> None:
        # The session sends this after the frames before the close, so the order stays.
        await self._sio.emit(
            self._close_event, {"code": code, "reason": reason}, to=self.sid, namespace=self._namespace
        )
        await self._sio.disconnect(self.sid, namespace=self._namespace)


def attach(
    server: Server,
    sio: Any,
    *,
    namespace: str = "/dovetail",
    event: str = "dovetail",
    close_event: str = "dovetail:close",
) -> Callable[[], Awaitable[None]]:
    """Serves each socket of the namespace with the server. Gives an async function that stops it.

    The stop function removes the handlers and closes each open session with 1001. It raises
    `ValueError` when the buffer limit of the Socket.IO server cannot hold the largest frame.
    """
    need = min_buffer_size(server)
    have = sio.eio.max_http_buffer_size
    if have < need:
        raise ValueError(
            f"dovetail: the Socket.IO server takes packets of {have} bytes or less. "
            f"Set max_http_buffer_size={need} or more. "
            'Socket.IO encodes each frame as a JSON string, so each " and \\ of a frame takes two bytes.'
        )
    sessions: dict[str, Session] = {}

    async def on_connect(sid: str, environ: Any = None, auth: Any = None) -> None:
        sessions[sid] = server.connect(SocketIoSink(sio, sid, namespace, event, close_event))

    async def on_frame(sid: str, *args: Any) -> None:
        session = sessions.get(sid)
        if session is None:
            return
        # A frame is one string. Anything else goes in as "", so the client gets `invalid-message`.
        text = args[0] if len(args) == 1 and isinstance(args[0], str) else ""
        # The session runs its frames in order, also when python-socketio runs each event in its
        # own task (`async_handlers`): the tasks start in order, and the lock of the session is fair.
        await session.receive(text)

    async def on_disconnect(sid: str, reason: Any = None) -> None:
        session = sessions.pop(sid, None)
        if session is not None:
            await session.closed()

    handlers: dict[str, Callable[..., Awaitable[None]]] = {
        "connect": on_connect,
        event: on_frame,
        "disconnect": on_disconnect,
    }
    for name, handler in handlers.items():
        sio.on(name, handler, namespace=namespace)

    async def detach() -> None:
        registered = sio.handlers.get(namespace, {})
        for name, handler in handlers.items():
            if registered.get(name) is handler:
                del registered[name]
        for sid in list(sessions):
            session = sessions.pop(sid)
            await session.close(1001, "server closed")

    return detach
