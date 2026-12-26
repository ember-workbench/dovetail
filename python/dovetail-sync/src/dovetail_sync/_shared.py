"""The code that the modules share: the times, the room names, and the HTTP requests of a client.

A module is a part of the server with its own resource, as the locks or the comments. This file
is internal.
"""

from __future__ import annotations

import datetime
import json
from collections.abc import Awaitable, Callable, Iterable
from typing import Any

#: The status and the JSON:API body of an HTTP answer.
Answer = tuple[int, dict[str, Any]]
#: The method, the ``Authorization`` header and the body of an HTTP request.
Request = tuple[str, str, bytes]

TITLES = {
    400: "Bad request",
    401: "Unauthorized",
    403: "Forbidden",
    404: "Not found",
    405: "Method not allowed",
    413: "Content too large",
}


def iso(seconds: float) -> str:
    """A time in seconds as the text of the wire: ISO 8601 in UTC, with milliseconds."""
    at = datetime.datetime.fromtimestamp(seconds, datetime.UTC)
    return at.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def room_names(rooms: str | Iterable[Any] | None, default: Callable[[], list[str]]) -> list[str]:
    """The rooms that a caller gives: one name or more. ``default`` makes the names for None."""
    if rooms is None:
        return default()
    return [rooms] if isinstance(rooms, str) else [str(name) for name in rooms]


def name_of(user: Any) -> str | None:
    """The ``name`` of a user, as text."""
    name = user.get("name") if isinstance(user, dict) else getattr(user, "name", None)
    return None if name is None else str(name)


def refuse(status: int, title: str | None = None) -> Answer:
    """The answer for a request that is refused."""
    return status, {"errors": [{"status": str(status), "title": title or TITLES[status]}]}


def bearer(authorization: str) -> str | None:
    """The token of an ``Authorization`` header, or None."""
    return authorization[7:] if authorization.startswith("Bearer ") else None


async def answer(
    server: Any,
    request: Request,
    work: Callable[[Any, dict[str, Any]], Awaitable[Answer]],
    *,
    actions: tuple[str, ...],
    most: int,
) -> Answer:
    """One request of a client to a module: ``POST`` of a JSON object with one of ``actions``.

    ``work`` gets the user and the object, and gives the answer. ``most``: the most bytes of the
    body.
    """
    method, authorization, body = request
    if method != "POST":
        return refuse(405)
    user = await server.authenticate(bearer(authorization))
    if user is None:
        return refuse(401)
    if len(body) > most:
        return refuse(413)
    asked = _object(body)
    if asked is None or asked.get("action") not in actions:
        return refuse(400)
    return await work(user, asked)


def _object(body: bytes) -> dict[str, Any] | None:
    """The JSON object of a body, or None."""
    try:
        parsed = json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return None
    return parsed if isinstance(parsed, dict) else None


def text_of(asked: dict[str, Any], name: str) -> str | None:
    """A field of a request that must be a text. None when it is not a text, or empty.

    A lone surrogate (as ``"\\ud800"`` in JSON) is not valid UTF-8, so the protocol refuses it.
    """
    value = asked.get(name)
    if not isinstance(value, str) or not value:
        return None
    try:
        value.encode()
    except UnicodeEncodeError:
        return None
    return value


def target_of(asked: dict[str, Any]) -> dict[str, str] | None:
    """The ``target`` of a request, or None when it is not valid.

    A type has no colon, so the name of the room of a record is clear.
    """
    target = asked.get("target")
    if not isinstance(target, dict):
        return None
    type, id = text_of(target, "type"), text_of(target, "id")
    if type is None or id is None:
        return None
    if ":" in type or len(type) + len(id) > 512:
        return None
    return {"type": type, "id": id}
