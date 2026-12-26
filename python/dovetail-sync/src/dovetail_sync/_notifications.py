"""The ``notification`` resource of a server, and its times (ADR 0009). Internal."""

from __future__ import annotations

from typing import Any

from . import protocol
from .session import call

TIMES = ("readAt", "seenAt", "archivedAt")


def new_notification(
    id: str, at: str, attributes: dict[str, Any], **related: dict[str, str]
) -> dict[str, Any]:
    """A notification that the user did not see yet. ``related``: the ``actor`` and the ``target``."""
    return {
        "type": protocol.NOTIFICATION_TYPE,
        "id": id,
        "attributes": {**attributes, "createdAt": at, "readAt": None, "seenAt": None, "archivedAt": None},
        "relationships": {name: {"data": ref} for name, ref in related.items()},
    }


async def set_times(store: Any, user_id: str, data: dict[str, Any]) -> dict[str, Any] | None:
    """Sets the times of a notification that have no value yet. None when it does not exist."""
    stored = await call(store.get, user_id, data["id"])
    if not stored:
        return None
    # A time goes from null to a value only once. So a queued write with old values does not
    # undo a newer change (for example, a mark read with ``archivedAt: null`` after an archive).
    attributes = data.get("attributes") or {}
    changes = {
        key: attributes[key]
        for key in TIMES
        if isinstance(attributes.get(key), str) and stored["attributes"].get(key) is None
    }
    return await call(store.update, user_id, data["id"], changes)
