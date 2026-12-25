"""Dovetail for FastAPI: a middleware that serves the routes of ``dovetail-sync``.

::

    from dovetail_fastapi import DovetailMiddleware
    from dovetail_sync.server import Server
    from fastapi import FastAPI

    server = Server(authenticate=..., authorize=..., handle_write=...)
    app = FastAPI()
    app.add_middleware(DovetailMiddleware, server=server)

It serves ``/dovetail/ws``, ``/dovetail/sse``, ``/dovetail/socket.io`` and
``/dovetail/notifications``. Each other path goes to the app.
"""

from __future__ import annotations

from typing import Any

from dovetail_sync.asgi import DovetailASGI
from dovetail_sync.server import Server

__all__ = ["DovetailMiddleware"]


class DovetailMiddleware:
    """The routes of ``server`` under ``path``, before the routes of ``app``.

    ``options`` are the other options of ``DovetailASGI``: ``limits``, ``bus`` and ``socketio``.
    """

    def __init__(self, app: Any, server: Server, *, path: str = "/dovetail", **options: Any) -> None:
        self.dovetail = DovetailASGI(server, path=path, fallback=app, **options)

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        if scope["type"] != "lifespan":
            await self.dovetail(scope, receive, send)
            return

        # DovetailASGI gives the lifespan to the app, so it does not stop its hub.
        async def stop_then_send(message: Any) -> None:
            if message["type"].startswith("lifespan.shutdown."):
                self.dovetail.hub.stop()
            await send(message)

        await self.dovetail(scope, receive, stop_then_send)
