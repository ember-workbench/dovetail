"""The notifications of each user in the database."""

from __future__ import annotations

from typing import Any

from asgiref.sync import sync_to_async
from django.db import router, transaction

Resource = dict[str, Any]

#: The attributes that a change can set, and the columns that it writes.
TIMES = ("readAt", "seenAt", "archivedAt")
COLUMNS = ("payload", "unread", "archived")

FILTERS: dict[str, dict[str, bool]] = {
    "all": {"archived": False},
    "unread": {"archived": False, "unread": True},
    "archived": {"archived": True},
}


class ModelNotificationStore:
    """The notifications of each user in the table ``dovetail_notifications``.

    Each process sees the same notifications. It has the methods of
    ``dovetail_sync.stores.MemoryNotificationStore``, as coroutines on the async ORM.
    """

    async def add(self, user_id: str, notification: Resource) -> None:
        await self._rows(user_id).acreate(
            user_id=str(user_id), uid=notification["id"], payload=notification, **self._state(notification)
        )

    async def get(self, user_id: str, id: str) -> Resource | None:
        row = await self._rows(user_id).filter(uid=id).order_by("pk").afirst()
        return row.payload if row else None

    async def list(
        self, user_id: str, *, filter: str = "all", before: str | None = None, limit: int = 20
    ) -> dict[str, Any]:
        """A page of notifications, the newest first: ``{"data": [...], "next": id or None}``."""
        if filter not in FILTERS:
            raise ValueError(f"unknown filter: {filter}")
        limit = min(max(int(limit), 1), 100)
        rows = self._rows(user_id).filter(**FILTERS[filter])
        if before is not None:
            # The cursor can be a notification that left the filter, as one that is now read.
            anchor = await self._rows(user_id).filter(uid=before).order_by("pk").afirst()
            if anchor is None:
                return {"data": [], "next": None}
            rows = rows.filter(pk__lt=anchor.pk)
        found = [row.payload async for row in rows.order_by("-pk")[: limit + 1]]
        data = found[:limit]
        return {"data": data, "next": data[-1]["id"] if len(found) > limit else None}

    async def update(self, user_id: str, id: str, changes: dict[str, Any]) -> Resource | None:
        """Changes ``readAt``, ``seenAt`` or ``archivedAt``. None when the user has no such notification."""
        changed = await sync_to_async(self._change)(user_id, {"uid": id}, changes, limit=1)
        return changed[0] if changed else None

    async def mark_all_read(self, user_id: str, at: str) -> list[Resource]:
        """Sets ``readAt`` on each unread notification, and gives the ones that changed."""
        return await sync_to_async(self._change)(user_id, FILTERS["unread"], {"readAt": at})

    async def unread_count(self, user_id: str) -> int:
        return await self._rows(user_id).filter(**FILTERS["unread"]).acount()

    @staticmethod
    def _rows(user_id: str) -> Any:
        from .models import Notification

        return Notification.objects.filter(user_id=str(user_id))

    @staticmethod
    def _state(notification: Resource) -> dict[str, bool]:
        attributes = notification["attributes"]
        return {
            "unread": attributes.get("readAt") is None,
            "archived": attributes.get("archivedAt") is not None,
        }

    def _change(
        self, user_id: str, which: dict[str, Any], changes: dict[str, Any], limit: int | None = None
    ) -> list[Resource]:
        """Changes the first ``limit`` notifications of ``which``, and gives them.

        It locks the rows. The times of a notification are in one JSON column, so without the lock,
        one of two changes at the same time is lost.
        """
        times = {key: changes[key] for key in TIMES if key in changes}
        database = router.db_for_write(self._rows(user_id).model)
        with transaction.atomic(using=database):
            query = self._rows(user_id).using(database).filter(**which).order_by("pk")
            rows = list(query.select_for_update()[:limit])
            for row in rows:
                row.payload["attributes"].update(times)
                for column, value in self._state(row.payload).items():
                    setattr(row, column, value)
            query.model.objects.using(database).bulk_update(rows, COLUMNS, batch_size=500)
        return [row.payload for row in rows]
