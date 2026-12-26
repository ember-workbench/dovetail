"""The HTTP endpoints of the modules that an app has. Internal.

Each module gives the status and the body of its answers, so this file has only the ASGI part.
The code of a module is imported at its first request.
"""

from __future__ import annotations

import importlib
from functools import partial
from typing import Any

from ._http import ASGIApp, Receive, Scope, Send, error, header, json_api, read_body

#: For each path: the attribute of the app with the module, which is also the name of the file of
#: the module, and the constant of that file with the most bytes of a request.
MODULES = {
    "/locks": ("locks", "MAX_BODY"),
    "/comments": ("comments", "MAX_REQUEST"),
    "/ai": ("ai", "MAX_BODY"),
    "/webhooks": ("webhooks", "MAX_REQUEST"),
    "/support": ("support", "MAX_REQUEST"),
}
INBOX = "/webhooks/"


class ModuleRoutes:
    """The endpoints of the modules of ``app``. A module, or a function that gives it."""

    def __init__(self, app: Any) -> None:
        self._app = app
        self._served = {route for route, (name, _) in MODULES.items() if getattr(app, name) is not None}

    def endpoint(self, route: str) -> ASGIApp | None:
        """The endpoint of a path, or None. A module reads the method itself."""
        if route in self._served:
            return partial(self._manage, *MODULES[route])
        if route.startswith(INBOX) and self._app.webhooks is not None:
            return partial(self._inbox, route.removeprefix(INBOX))
        return None

    async def _manage(self, name: str, limit: str, scope: Scope, receive: Receive, send: Send) -> None:
        """The endpoint of a module: it reads the body, and the module gives the answer."""
        most = getattr(importlib.import_module(f".{name}", __package__), limit)
        module = self._module(name)
        body = await read_body(receive, most)
        if body is None:
            return
        status, answer = await module.handle(scope["method"], header(scope, b"authorization"), body)
        await json_api(send, status, answer)

    async def _inbox(self, source: str, scope: Scope, receive: Receive, send: Send) -> None:
        """The webhook inbox: one path for each source."""
        if "/" in source:
            await error(send, 404, "Not found")
            return
        if scope["method"] != "POST":
            await error(send, 405, "Method not allowed")
            return
        hooks = self._module("webhooks")
        body = await read_body(receive, hooks.max_body)
        if body is None:
            return
        headers = {
            key.decode("latin-1").lower(): value.decode("latin-1") for key, value in scope.get("headers", [])
        }
        status, answer = await hooks.receive(source, headers, body)
        await json_api(send, status, answer)

    def _module(self, name: str) -> Any:
        module = getattr(self._app, name)
        return module() if callable(module) else module
