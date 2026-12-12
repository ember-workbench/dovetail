"""The hooks of the tests. The setting DOVETAIL names them with dotted paths."""

from __future__ import annotations

from typing import Any

from tests.app.models import BlogPost


def authenticate(token: str) -> dict[str, str] | None:
    return None if token == "bad" else {"id": token}


def authorize(user: Any, room: str, action: str) -> bool:
    return room != "secret"


def handle_write(write: dict[str, Any]) -> dict[str, Any]:
    """A plain hook that uses the ORM: the server runs it through sync_to_async."""
    op = write["op"]
    if op["op"] == "delete":
        return {"ok": True}
    data = op["document"]["data"]
    post = BlogPost.objects.create(title=data["attributes"]["title"])
    attributes = {**data["attributes"], "editedBy": write["user"]["id"], "pk": post.pk}
    return {"ok": True, "document": {"data": {**data, "attributes": attributes}}}
