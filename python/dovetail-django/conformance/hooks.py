"""The fixture hooks of the conformance contract (packages/conformance/README.md). The Node
fixture (`suite/fixture.ts`) and the Rails app (`ruby/dovetail-rails/conformance/server.rb`) have
the same hooks.

They are plain functions, as most hooks of a Django app are: the server runs them through
`sync_to_async`, and `dovetail_django.notify` goes back to the event loop.
"""

from __future__ import annotations

import sys
import traceback
from typing import Any

import dovetail_django


def authenticate(token: str) -> dict[str, str] | None:
    return None if token == "bad" else {"id": token or "anonymous"}


def authorize(user: Any, room: str, action: str) -> bool:
    return room != "conformance:forbidden" and not (room == "conformance:read-only" and action == "write")


def handle_write(write: dict[str, Any]) -> dict[str, Any]:
    op = write["op"]
    user_id = write["user"]["id"]
    if op["op"] == "delete" or not isinstance(op["document"]["data"], dict):
        return {"ok": True}
    data = op["document"]["data"]
    attributes = data.get("attributes") or {}
    if attributes.get("title") == "":
        error = {"status": "422", "title": "Invalid", "source": {"pointer": "/data/attributes/title"}}
        return {"ok": False, "status": 422, "errors": [error]}
    if data["type"] == "comment" and isinstance(attributes.get("notify"), str):
        dovetail_django.notify(
            attributes["notify"],
            id=f"n-{data['id']}",
            verb="commented",
            actor={"type": "user", "id": user_id},
            target={"type": "comment", "id": data["id"]},
        )
        return {"ok": True}
    return {"ok": True, "document": {"data": {**data, "attributes": {**attributes, "editedBy": user_id}}}}


def quiet(message: str) -> None:
    """The conformance app uses the memory cache on purpose: one process."""


def on_error(error: BaseException) -> None:
    """A hook error gives `internal` to the client. The log of the suite shows its trace."""
    traceback.print_exception(error, file=sys.stderr)
