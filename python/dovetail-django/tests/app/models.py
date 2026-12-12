"""The models of the tests."""

from __future__ import annotations

from typing import Any

from django.db import models

from dovetail_django.decorators import broadcasts, notifies


@broadcasts(to=lambda note: f"note:{note.pk}", attributes=["title", "created_at", "updated_at"])
class Note(models.Model):
    title = models.CharField(max_length=200)
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)


def _author(comment: Comment) -> dict[str, Any]:
    return {"type": "user", "id": comment.author_id}


@broadcasts(to=lambda comment: f"note:{comment.note_id}", type="comment", attributes=["body"])
@notifies(to="recipient_id", verb="commented", actor=_author, target="note")
class Comment(models.Model):
    note = models.ForeignKey(Note, on_delete=models.CASCADE)
    body = models.TextField()
    author_id = models.CharField(max_length=50)
    recipient_id = models.CharField(max_length=50, null=True)


class BlogPost(models.Model):
    """A model with no decorator: the write hook of the tests makes one."""

    title = models.CharField(max_length=200)
