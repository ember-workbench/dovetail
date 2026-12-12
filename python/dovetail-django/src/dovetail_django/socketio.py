"""Socket.IO in a Django app (the extra `socketio`: `pip install "dovetail-django[socketio]"`).

```python
# asgi.py
from dovetail_django.socketio import application as with_socketio

application = with_socketio(ProtocolTypeRouter({...}))
```

`application(app)` puts a python-socketio ASGI app around the ASGI app of the host. It uses the
same server, fanout and stores as `DovetailConsumer`. Each frame is one event `dovetail` with
one string argument (ADR 0032). Each socket gets its own channel of the channel layer and a
task that reads it, so the socket gets the relays of its rooms from each process.
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from typing import Any

from channels.layers import BaseChannelLayer, get_channel_layer
from django.core.exceptions import ImproperlyConfigured
from dovetail_sync.server import Session
from dovetail_sync.socketio import SocketIoSink, min_buffer_size

import dovetail_django

from .conf import alias
from .fanout import RELAY

__all__ = ["ChannelSocketIoSink", "application", "attach"]


class ChannelSocketIoSink(SocketIoSink):
    """The wire of one Socket.IO socket, with the channel of its relays."""

    def __init__(self, sio: Any, sid: str, namespace: str, event: str, close_event: str, channel_name: str) -> None:
        super().__init__(sio, sid, namespace, event, close_event)
        self.channel_name = channel_name


def _layer() -> BaseChannelLayer:
    layer = get_channel_layer(alias("CHANNEL_LAYER"))
    if layer is None:
        raise ImproperlyConfigured(f"Dovetail needs a channel layer: set CHANNEL_LAYERS[{alias('CHANNEL_LAYER')!r}].")
    return layer


async def _read(layer: BaseChannelLayer, channel: str) -> None:
    """Gives each relay on the channel of a socket to the fanout, in order."""
    while True:
        event = await layer.receive(channel)
        if event.get("type") == RELAY:
            receive = getattr(dovetail_django.get_fanout(), "receive", None)
            if receive is not None:
                await receive(channel, event)


def attach(
    sio: Any,
    *,
    namespace: str = "/dovetail",
    event: str = "dovetail",
    close_event: str = "dovetail:close",
) -> Callable[[], Awaitable[None]]:
    """Serves each socket of the namespace of a python-socketio `AsyncServer`.

    It gives an async function that removes the handlers and closes each open socket with 1001.
    It raises `ValueError` when the buffer limit of the Socket.IO server cannot hold the largest
    frame of the server.
    """
    need = min_buffer_size(dovetail_django.server())
    have = sio.eio.max_http_buffer_size
    if have < need:
        raise ValueError(
            f"dovetail: the Socket.IO server takes packets of {have} bytes or less. "
            f"Set max_http_buffer_size={need} or more. "
            'Socket.IO encodes each frame as a JSON string, so each " and \\ of a frame takes two bytes.'
        )
    layer = _layer()
    sockets: dict[str, tuple[Session, asyncio.Task[None]]] = {}

    async def on_connect(sid: str, environ: Any = None, auth: Any = None) -> None:
        channel = await layer.new_channel()
        session = dovetail_django.server().connect(
            ChannelSocketIoSink(sio, sid, namespace, event, close_event, channel)
        )
        dovetail_django.start_sweeps()
        sockets[sid] = (session, asyncio.get_running_loop().create_task(_read(layer, channel)))

    async def on_frame(sid: str, *args: Any) -> None:
        found = sockets.get(sid)
        if found is None:
            return
        # A frame is one string. Anything else goes in as "", so the client gets `invalid-message`.
        await found[0].receive(args[0] if len(args) == 1 and isinstance(args[0], str) else "")

    async def on_disconnect(sid: str, reason: Any = None) -> None:
        found = sockets.pop(sid, None)
        if found is not None:
            session, reader = found
            reader.cancel()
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
        for sid in list(sockets):
            session, reader = sockets.pop(sid)
            reader.cancel()
            await session.close(1001, "server closed")
            # The close waits in the outbox of the session: send it before the stop ends.
            await session.flush()

    return detach


def application(
    app: Any,
    *,
    namespace: str = "/dovetail",
    path: str = "socket.io",
    **options: Any,
) -> Any:
    """Puts Socket.IO around the ASGI app `app`, at `/<path>/`. Other requests go to `app`.

    The other keyword arguments go to `socketio.AsyncServer`, for example
    `cors_allowed_origins`. The buffer limit holds the largest frame of the server.
    """
    try:
        import socketio
    except ImportError as error:
        raise ImproperlyConfigured('Dovetail: install "dovetail-django[socketio]" for Socket.IO.') from error
    options.setdefault("max_http_buffer_size", min_buffer_size(dovetail_django.server()))
    sio = socketio.AsyncServer(async_mode="asgi", **options)
    attach(sio, namespace=namespace)
    return socketio.ASGIApp(sio, other_asgi_app=app, socketio_path=path)
