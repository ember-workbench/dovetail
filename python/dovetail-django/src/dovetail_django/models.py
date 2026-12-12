"""The tables of Dovetail. `python manage.py migrate` makes them."""

from __future__ import annotations

from django.db import models

# A room name and a document name have 256 UTF-16 units or less (docs/protocol.md). A character
# is one unit or more, so 256 characters hold each name.
NAME_LENGTH = 256


class Notification(models.Model):
    """One notification of one user (ADR 0009). `payload` is the JSON:API resource."""

    uid = models.CharField(max_length=255)
    user_id = models.CharField(max_length=255)
    payload = models.TextField()
    read_at = models.CharField(max_length=64, null=True)
    archived_at = models.CharField(max_length=64, null=True)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = "dovetail_notifications"
        constraints = [models.UniqueConstraint(fields=["user_id", "uid"], name="dovetail_notification_uid")]
        indexes = [models.Index(fields=["user_id", "id"], name="dovetail_notification_user")]


class Doc(models.Model):
    """One CRDT document of a room. `size` is the bytes of its updates."""

    room = models.CharField(max_length=NAME_LENGTH)
    doc = models.CharField(max_length=NAME_LENGTH)
    size = models.BigIntegerField(default=0)

    class Meta:
        db_table = "dovetail_docs"
        constraints = [models.UniqueConstraint(fields=["room", "doc"], name="dovetail_doc_name")]


class DocUpdate(models.Model):
    """One stored CRDT update of a document, as base64. The server does not read it."""

    document = models.ForeignKey(Doc, on_delete=models.CASCADE, related_name="updates")
    body = models.TextField()

    class Meta:
        db_table = "dovetail_doc_updates"
        indexes = [models.Index(fields=["document", "id"], name="dovetail_doc_update_order")]
