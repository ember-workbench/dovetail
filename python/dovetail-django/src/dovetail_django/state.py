"""The server and the ASGI app of this process."""

from __future__ import annotations

import asyncio
import threading
from typing import Any

_lock = threading.RLock()
_built: dict[str, Any] = {}


def built() -> dict[str, Any]:
    """The server of the settings, with the options of the ASGI app."""
    with _lock:
        if not _built:
            from .conf import build

            _built.update(build())
        return _built


def server() -> Any:
    return built()["server"]


def application(fallback: Any = None) -> Any:
    with _lock:
        made = built()
        if "app" not in made:
            from dovetail_sync.asgi import DovetailASGI

            made["app"] = DovetailASGI(
                made["server"],
                path=made["path"],
                fallback=fallback,
                bus=made["bus"],
                socketio=made["socketio"],
            )
        elif fallback is not None:
            made["app"].fallback = fallback
        return made["app"]


def loop() -> asyncio.AbstractEventLoop | None:
    """The event loop of the connections of this process. None when it has no connection yet."""
    app = _built.get("app")
    return app.hub.loop if app else None


def reset() -> None:
    with _lock:
        if "app" in _built:
            _built["app"].hub.stop()
        if _built.get("link"):
            _built["link"].stop()
        _built.clear()
