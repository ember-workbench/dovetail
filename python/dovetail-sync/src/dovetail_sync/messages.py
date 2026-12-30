"""The answers of the server to a message, and what it reads in a document."""

from __future__ import annotations

from typing import Any

from . import protocol

Message = dict[str, Any]


def has_notification(document: dict[str, Any]) -> bool:
    """True when the document has a notification resource, in ``data`` or in ``included``."""
    resources: list[Any] = []
    for part in (document.get("data"), document.get("included")):
        resources.extend(part if isinstance(part, list) else [part])
    return any(isinstance(r, dict) and r.get("type") == protocol.NOTIFICATION_TYPE for r in resources)


def error_message(message: Message, code: str, text: str) -> Message:
    """An error names its request, or the document of a message that has no id (ADR 0045)."""
    error: Message = {"type": "error", "code": code, "message": text}
    if "id" in message:
        error["ref"] = message["id"]
    if message.get("type") in ("doc-update", "doc-sync"):
        error |= {"room": message["room"], "doc": message["doc"]}
    return error


def reject_message(message: Message, status: int, title: str) -> Message:
    return {
        "type": "reject",
        "ref": message["id"],
        "status": status,
        "errors": [{"status": str(status), "title": title}],
    }
