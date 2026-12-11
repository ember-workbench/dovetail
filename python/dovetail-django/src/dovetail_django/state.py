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
            if _has_support():
                # The desk guards the rooms of the agents, so the server has it from its start.
                _desk()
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
                locks=_keeper,
                comments=_board,
                ai=_responses,
                webhooks=_webhooks,
                support=_desk if _has_support() else None,
            )
        elif fallback is not None:
            made["app"].fallback = fallback
        return made["app"]


def _keeper() -> Any:
    from .locks import keeper

    return keeper()


def _board() -> Any:
    from .comments import board

    return board()


def _responses() -> Any:
    from .ai import responses

    return responses()


def _webhooks() -> Any:
    from .webhooks import hub

    return hub()


def _has_support() -> bool:
    from .conf import options

    return options().get("SUPPORT") is not None


def _desk() -> Any:
    from .support import desk

    return desk()


def loop() -> asyncio.AbstractEventLoop | None:
    """The event loop of the connections of this process. None when it has no connection yet."""
    app = _built.get("app")
    return app.hub.loop if app else None


def wait(refusal: str, function: Any, *args: Any, **kwargs: Any) -> Any:
    """Runs a coroutine function of the server from sync code, and gives its result.

    In async code it raises ``RuntimeError(refusal)``.
    """
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        pass
    else:
        raise RuntimeError(refusal)
    running = loop()
    # The connections of this process are in one event loop, and their queues are not safe for
    # another thread. Thus the work goes to that loop.
    if running is not None and running.is_running():
        return asyncio.run_coroutine_threadsafe(function(*args, **kwargs), running).result()
    from asgiref.sync import async_to_sync

    return async_to_sync(function)(*args, **kwargs)


def reset() -> None:
    with _lock:
        if "app" in _built:
            _built["app"].hub.stop()
        if _built.get("link"):
            _built["link"].stop()
        _built.clear()
