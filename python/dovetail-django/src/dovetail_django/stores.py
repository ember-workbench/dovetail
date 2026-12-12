"""The stores of a Django app, in the database: the notifications and the doc updates.

The methods are plain functions. The server runs them through `sync_to_async`, so they can use the
ORM. Each process sees the same rows.
"""

from __future__ import annotations

import json
from typing import Any

from django.db import transaction
from django.db.models import F, QuerySet
from dovetail_sync.stores import TooLarge

from .models import Doc, DocUpdate, Notification

__all__ = ["ModelDocPersistence", "ModelNotificationStore"]

# The changes that a user can make to a notification.
CHANGES = ("readAt", "seenAt", "archivedAt")


def _to_int(value: Any) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0


class ModelNotificationStore:
    """The notifications of each user, in the table `dovetail_notifications`.

    It has the methods of `dovetail_sync.stores.MemoryNotificationStore`, as plain functions.
    """

    def add(self, user_id: str, notification: dict[str, Any]) -> None:
        attributes = notification["attributes"]
        Notification.objects.create(
            uid=notification["id"],
            user_id=user_id,
            payload=json.dumps(notification, ensure_ascii=False),
            read_at=attributes.get("readAt"),
            archived_at=attributes.get("archivedAt"),
        )

    def users(self) -> int:
        """The users that have notifications."""
        return Notification.objects.values("user_id").distinct().count()

    def get(self, user_id: str, id: str) -> dict[str, Any] | None:
        row = self._scope(user_id).filter(uid=id).first()
        return _resource(row) if row is not None else None

    def list(
        self,
        user_id: str,
        filter: str = "all",
        before: str | None = None,
        limit: Any = 20,
    ) -> dict[str, Any]:
        """A page of notifications, the newest first: `{"data": [...], "next": ...}`.

        `next` is the `before` of the older page, or None. The cursor can be a notification that
        left the filter, as one that is now read.
        """
        size = min(max(_to_int(limit), 1), 100)
        rows = _filtered(self._scope(user_id), filter).order_by("-id")
        if before is not None:
            anchor = self._scope(user_id).filter(uid=before).first()
            if anchor is None:
                return {"data": [], "next": None}
            rows = rows.filter(id__lt=anchor.id)
        found = list(rows[: size + 1])
        data = [_resource(row) for row in found[:size]]
        return {"data": data, "next": data[-1]["id"] if len(found) > size else None}

    def update(self, user_id: str, id: str, changes: dict[str, Any]) -> dict[str, Any] | None:
        """Changes `readAt`, `seenAt` or `archivedAt`. None when the user has no such notification."""
        row = self._scope(user_id).filter(uid=id).first()
        return _change(row, changes) if row is not None else None

    def mark_all_read(self, user_id: str, at: str) -> list[dict[str, Any]]:
        """Sets `readAt` on each unread notification, and gives the ones that changed."""
        rows = _filtered(self._scope(user_id), "unread").order_by("id")
        return [_change(row, {"readAt": at}) for row in rows]

    def unread_count(self, user_id: str) -> int:
        return _filtered(self._scope(user_id), "unread").count()

    def _scope(self, user_id: str) -> QuerySet[Notification]:
        return Notification.objects.filter(user_id=str(user_id))


def _resource(row: Notification) -> dict[str, Any]:
    resource: dict[str, Any] = json.loads(row.payload)
    return resource


def _filtered(rows: QuerySet[Notification], filter: str) -> QuerySet[Notification]:
    if filter == "all":
        return rows.filter(archived_at__isnull=True)
    if filter == "unread":
        return rows.filter(archived_at__isnull=True, read_at__isnull=True)
    if filter == "archived":
        return rows.filter(archived_at__isnull=False)
    raise ValueError("unknown filter")


def _change(row: Notification, changes: dict[str, Any]) -> dict[str, Any]:
    notification = _resource(row)
    attributes = notification["attributes"]
    for key in CHANGES:
        if key in changes:
            attributes[key] = changes[key]
    row.payload = json.dumps(notification, ensure_ascii=False)
    row.read_at = attributes.get("readAt")
    row.archived_at = attributes.get("archivedAt")
    row.save(update_fields=["payload", "read_at", "archived_at", "updated_at"])
    return notification


class ModelDocPersistence:
    """The stored CRDT updates of each document, in the tables `dovetail_docs` and
    `dovetail_doc_updates`. The server does not read them.

    The row of a document keeps the size of its updates. A `select_for_update` of that row puts
    two appends to one document in order, so the size stays true (as the Postgres store of
    ADR 0028). `max_doc_bytes` limits each document (default 16 MiB of base64).
    """

    def __init__(self, max_doc_bytes: int = 16 * 1024 * 1024) -> None:
        self.max_doc_bytes = max_doc_bytes

    def append(self, room: str, doc: str, update: str) -> None:
        added = len(update.encode("utf-8"))
        if added > self.max_doc_bytes:
            raise self._too_large()
        with transaction.atomic():
            row, _ = Doc.objects.select_for_update().get_or_create(room=room, doc=doc)
            if row.size + added > self.max_doc_bytes:
                raise self._too_large()
            Doc.objects.filter(pk=row.pk).update(size=F("size") + added)
            DocUpdate.objects.create(document=row, body=update)

    def load(self, room: str, doc: str) -> list[str]:
        rows = DocUpdate.objects.filter(document__room=room, document__doc=doc).order_by("id")
        return list(rows.values_list("body", flat=True))

    def _too_large(self) -> TooLarge:
        return TooLarge(f"The document is larger than {self.max_doc_bytes} bytes.")
