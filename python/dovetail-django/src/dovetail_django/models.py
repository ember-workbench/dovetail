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
