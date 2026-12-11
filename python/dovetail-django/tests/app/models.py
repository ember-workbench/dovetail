from django.db import models

import dovetail_django
from dovetail_django import audit


class User(models.Model):
    name = models.CharField(max_length=100)


@dovetail_django.broadcasts(
    to=lambda note: f"note:{note.pk}", attributes=["title", "word_count", "edited_at"]
)
class Note(models.Model):
    title = models.CharField(max_length=100)
    secret = models.CharField(max_length=100, default="")
    word_count = models.IntegerField(default=0)
    edited_at = models.DateTimeField(null=True)


@dovetail_django.notifies(to="recipients", verb="commented", actor="author", target="note")
@dovetail_django.broadcasts(
    to="rooms",
    type="remark",
    document=lambda comment: {
        "data": {"type": "remark", "id": str(comment.pk), "attributes": {"body": comment.body}}
    },
)
class Comment(models.Model):
    note = models.ForeignKey(Note, on_delete=models.CASCADE)
    author = models.ForeignKey(User, on_delete=models.CASCADE)
    body = models.TextField()

    def rooms(self):
        return [f"note:{self.note_id}", "comments"]

    def recipients(self):
        return User.objects.exclude(pk=self.author_id).order_by("pk")


@audit.audits()
class Invoice(models.Model):
    number = models.CharField(max_length=20)
    state = models.CharField(max_length=20, default="draft")
    api_token = models.CharField(max_length=40, default="")
    team = models.ForeignKey(User, null=True, on_delete=models.SET_NULL)
    amount = models.DecimalField(max_digits=8, decimal_places=2, null=True)
    updated_at = models.DateTimeField(auto_now=True)


@audit.audits(
    only=["title"],
    type="doc",
    rooms=lambda draft: [f"audit:doc:{draft.pk}", "team:1"],
    actor=lambda draft: {"type": "user", "id": draft.owner_id},
    metadata=lambda draft: {"words": len(draft.body.split())},
)
class Draft(models.Model):
    title = models.CharField(max_length=100)
    body = models.TextField(default="")
    owner_id = models.CharField(max_length=20, default="")
