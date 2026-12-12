"""The model decorators: `@broadcasts` and `@notifies` send after the commit."""

from __future__ import annotations

import json
from collections.abc import Iterator
from typing import Any

import pytest
from asgiref.sync import sync_to_async
from django.db import models, transaction
from django.db.models.signals import post_save
from django.test import override_settings
from dovetail_sync.server import LocalFanout
from dovetail_sync.stores import MemoryNotificationStore

import dovetail_django
from dovetail_django.decorators import broadcasts, notifies, type_of
from tests.app.models import BlogPost, Comment, Note

pytestmark = pytest.mark.django_db(transaction=True)


@pytest.fixture(autouse=True)
def local() -> Iterator[None]:
    """One process: the relays go through a LocalFanout, so a test reads them at once."""
    with override_settings(
        DOVETAIL={
            "AUTHENTICATE": "tests.hooks.authenticate",
            "AUTHORIZE": "tests.hooks.authorize",
            "FANOUT": LocalFanout(),
            "NOTIFICATIONS": MemoryNotificationStore(),
            "ON_WARNING": "tests.settings.quiet",
        }
    ):
        yield


class Wire:
    """A wire in memory: it keeps each frame that the server sends."""

    def __init__(self) -> None:
        self.frames: list[dict[str, Any]] = []

    async def send_text(self, text: str) -> None:
        self.frames.append(json.loads(text))

    async def close(self, code: int, reason: str) -> None:
        return None


class Member:
    def __init__(self) -> None:
        self.wire = Wire()
        self.session = dovetail_django.server().connect(self.wire)

    async def next(self) -> dict[str, Any] | None:
        await self.session.flush()
        return self.wire.frames.pop(0) if self.wire.frames else None


async def member(room: str, token: str = "u1") -> Member:
    joined = Member()
    await joined.session.receive(json.dumps({"type": "hello", "versions": [1], "token": token}))
    await joined.session.receive(json.dumps({"type": "join", "id": "j", "room": room}))
    await joined.session.flush()
    joined.wire.frames.clear()
    return joined


async def test_broadcasts_a_document_after_a_commit_and_a_delete_after_a_delete() -> None:
    note = await sync_to_async(Note.objects.create)(title="Draft")
    wire = await member(f"note:{note.pk}")
    note.title = "Plan"
    await sync_to_async(note.save)()
    feed = await wire.next()
    assert feed is not None
    data = feed["ops"][0]["document"]["data"]
    assert data["type"] == "note" and data["id"] == str(note.pk)
    assert data["attributes"]["title"] == "Plan"
    assert set(data["attributes"]) == {"title", "createdAt", "updatedAt"}
    assert data["attributes"]["createdAt"].endswith("Z")
    pk = note.pk
    await sync_to_async(note.delete)()
    deleted = await wire.next()
    assert deleted is not None
    assert deleted["ops"] == [{"op": "delete", "ref": {"type": "note", "id": str(pk)}}]


async def test_sends_only_the_attributes_of_the_allowlist() -> None:
    note = await sync_to_async(Note.objects.create)(title="Plan")
    comment = await sync_to_async(Comment.objects.create)(note=note, body="Hi", author_id="u1")
    wire = await member(f"note:{note.pk}")
    comment.body = "Edit"
    await sync_to_async(comment.save)()
    feed = await wire.next()
    assert feed is not None
    data = feed["ops"][0]["document"]["data"]
    assert data["type"] == "comment"
    assert data["attributes"] == {"body": "Edit"}


def test_needs_an_allowlist_or_a_document_function_so_it_never_sends_each_column() -> None:
    with pytest.raises(ValueError, match="attributes"):
        broadcasts(to="x")

    def document(instance: models.Model) -> dict[str, Any]:
        return {"data": None}

    assert callable(broadcasts(to="x", document=document))


async def test_sends_nothing_for_a_transaction_that_rolls_back() -> None:
    note = await sync_to_async(Note.objects.create)(title="Draft")
    wire = await member(f"note:{note.pk}")

    def change() -> None:
        with transaction.atomic():
            note.title = "Gone"
            note.save()
            transaction.set_rollback(True)

    await sync_to_async(change)()
    assert await wire.next() is None


async def test_notifies_the_recipient_after_the_commit_of_a_new_record() -> None:
    note = await sync_to_async(Note.objects.create)(title="Plan")
    wire = await member("user:u2", "u2")
    comment = await sync_to_async(Comment.objects.create)(note=note, body="Hi", author_id="u1", recipient_id="u2")
    feed = await wire.next()
    assert feed is not None
    data = feed["ops"][0]["document"]["data"]
    assert data["type"] == "notification"
    assert data["attributes"]["verb"] == "commented" and data["attributes"]["readAt"] is None
    assert data["relationships"] == {
        "actor": {"data": {"type": "user", "id": "u1"}},
        "target": {"data": {"type": "note", "id": str(note.pk)}},
    }
    comment.body = "Edit"
    await sync_to_async(comment.save)()
    assert await wire.next() is None


async def test_notifies_no_one_when_the_recipient_is_none() -> None:
    note = await sync_to_async(Note.objects.create)(title="Plan")
    wire = await member("user:u2", "u2")
    await sync_to_async(Comment.objects.create)(note=note, body="Hi", author_id="u1")
    assert await wire.next() is None


async def test_notifies_and_publishes_through_the_module_api() -> None:
    wire = await member("user:u2", "u2")

    def notify() -> None:
        dovetail_django.notify(
            "u2", verb="mentioned", actor={"type": "user", "id": "u1"}, target={"type": "note", "id": "1"}
        )

    await sync_to_async(notify)()
    feed = await wire.next()
    assert feed is not None
    assert feed["ops"][0]["document"]["data"]["attributes"]["verb"] == "mentioned"
    await dovetail_django.anotify(
        "u2", verb="liked", actor={"type": "user", "id": "u1"}, target={"type": "note", "id": "1"}
    )
    liked = await wire.next()
    assert liked is not None and liked["ops"][0]["document"]["data"]["attributes"]["verb"] == "liked"
    room = await member("note:9")
    await sync_to_async(dovetail_django.publish)("note:9", {"data": {"type": "note", "id": "9"}})
    await sync_to_async(dovetail_django.remove)("note:9", {"type": "note", "id": "9"})
    assert (await room.next() or {})["ops"][0]["op"] == "upsert"
    assert (await room.next() or {})["ops"][0]["op"] == "delete"


async def test_notify_takes_a_model_instance_as_the_actor_and_the_target() -> None:
    wire = await member("user:u2", "u2")
    note = await sync_to_async(Note.objects.create)(title="Plan")
    post = await sync_to_async(BlogPost.objects.create)(title="News")
    await dovetail_django.anotify("u2", verb="cited", actor=post, target=note)
    feed = await wire.next()
    assert feed is not None
    relationships = feed["ops"][0]["document"]["data"]["relationships"]
    assert relationships["actor"]["data"] == {"type": "blog-post", "id": str(post.pk)}
    assert relationships["target"]["data"] == {"type": "note", "id": str(note.pk)}


def test_the_type_of_a_model_is_its_name_in_kebab_case() -> None:
    assert type_of(Note()) == "note"
    assert type_of(BlogPost()) == "blog-post"


def test_notifies_takes_create_update_or_both() -> None:
    for on in ("create", "update", ["create", "update"]):
        assert callable(notifies(to="u", verb="v", actor="a", on=on))
    for on in ("destroy", []):
        with pytest.raises(ValueError, match="on="):
            notifies(to="u", verb="v", actor="a", on=on)


async def test_notifies_on_update_with_a_second_decorator_on_one_model() -> None:
    @notifies(to="recipient_id", verb="edited", actor=lambda c: {"type": "user", "id": c.author_id}, on="update")
    @notifies(to=lambda c: [c.recipient_id, None], verb="replied", actor=lambda c: {"type": "user", "id": "x"})
    class Reply(models.Model):
        recipient_id = models.CharField(max_length=50)
        author_id = models.CharField(max_length=50)

        class Meta:
            app_label = "app"
            managed = False

    wire = await member("user:u2", "u2")
    reply = Reply(pk=5, recipient_id="u2", author_id="u1")
    def save(created: bool) -> None:
        post_save.send(sender=Reply, instance=reply, created=created, raw=False, using="default")

    await sync_to_async(save)(True)
    first = await wire.next()
    assert first is not None
    assert first["ops"][0]["document"]["data"]["attributes"]["verb"] == "replied"
    assert first["ops"][0]["document"]["data"]["relationships"]["target"]["data"] == {"type": "reply", "id": "5"}
    await sync_to_async(save)(False)
    second = await wire.next()
    assert second is not None and second["ops"][0]["document"]["data"]["attributes"]["verb"] == "edited"
    assert await wire.next() is None
