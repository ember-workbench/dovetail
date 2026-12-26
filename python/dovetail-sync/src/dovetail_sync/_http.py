"""The small parts of an ASGI answer and an ASGI request. Internal."""

from __future__ import annotations

import json
from collections.abc import Awaitable, Callable
from typing import Any

Scope = dict[str, Any]
Receive = Callable[[], Awaitable[dict[str, Any]]]
Send = Callable[[dict[str, Any]], Awaitable[None]]
ASGIApp = Callable[[Scope, Receive, Send], Awaitable[None]]

JSON_API = (b"content-type", b"application/vnd.api+json")


async def read_body(receive: Receive, maximum: int) -> bytes | None:
    """The body of a request. It stops after ``maximum`` bytes. None when the client stops first."""
    content = bytearray()
    while (event := await receive())["type"] == "http.request":
        content += event.get("body", b"")
        if len(content) > maximum or not event.get("more_body"):
            return bytes(content)
    return None


def header(scope: Scope, name: bytes) -> str:
    """The first header with this name, or an empty text."""
    for key, value in scope.get("headers", []):
        if key.lower() == name:
            return value.decode("latin-1")
    return ""


async def json_api(send: Send, status: int, body: dict[str, Any]) -> None:
    """Sends a JSON:API answer."""
    await send({"type": "http.response.start", "status": status, "headers": [JSON_API]})
    await send({"type": "http.response.body", "body": json.dumps(body).encode("utf-8")})


async def error(send: Send, status: int, title: str) -> None:
    """Sends a JSON:API error document."""
    await json_api(send, status, {"errors": [{"status": str(status), "title": title}]})


async def not_found(_scope: Scope, _receive: Receive, send: Send) -> None:
    await error(send, 404, "Not found")
