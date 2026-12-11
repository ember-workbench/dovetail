from django.db import models


class Notification(models.Model):
    """One notification of a user (ADR 0009): the JSON:API resource, and the columns of the filters."""

    uid = models.CharField(max_length=255)
    user_id = models.CharField(max_length=255)
    payload = models.JSONField()
    unread = models.BooleanField(default=True)
    archived = models.BooleanField(default=False)

    class Meta:
        db_table = "dovetail_notifications"
        indexes = (
            models.Index(fields=["user_id", "uid"], name="dovetail_n_user_uid"),
            models.Index(fields=["user_id", "archived", "unread"], name="dovetail_n_user_state"),
        )

    def __str__(self) -> str:
        return f"{self.user_id}: {self.uid}"


class AuditEvent(models.Model):
    """One event of the audit trail (ADR 0030): the JSON:API resource, and its place in the chain."""

    uid = models.CharField(max_length=255, unique=True)
    target_type = models.CharField(max_length=255)
    target_id = models.CharField(max_length=255)
    seq = models.PositiveIntegerField()
    payload = models.JSONField()
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "dovetail_audit_events"
        constraints = (
            # One event for each place in the chain of a record.
            models.UniqueConstraint(fields=["target_type", "target_id", "seq"], name="dovetail_a_chain"),
        )

    def __str__(self) -> str:
        return f"{self.target_type} {self.target_id} #{self.seq}"


class AuditEventRoom(models.Model):
    """A room of an audit event."""

    room = models.CharField(max_length=255)
    event = models.ForeignKey(AuditEvent, on_delete=models.CASCADE, related_name="rooms")

    class Meta:
        db_table = "dovetail_audit_event_rooms"
        indexes = (models.Index(fields=["room", "event"], name="dovetail_a_room"),)

    def __str__(self) -> str:
        return f"{self.room}: {self.event_id}"


class RecordComment(models.Model):
    """One comment on a record of any type (ADR 0033): the JSON:API resource, and its record."""

    uid = models.CharField(max_length=255, unique=True)
    target_type = models.CharField(max_length=255)
    target_id = models.CharField(max_length=255)
    payload = models.JSONField()
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "dovetail_comments"
        indexes = (models.Index(fields=["target_type", "target_id", "id"], name="dovetail_c_target"),)

    def __str__(self) -> str:
        return f"{self.target_type} {self.target_id}: {self.uid}"
