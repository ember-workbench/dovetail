from django.db import models

import dovetail_django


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
