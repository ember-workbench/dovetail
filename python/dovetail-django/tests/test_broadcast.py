import datetime

import pytest
from asgiref.sync import sync_to_async
from django.db import transaction

import dovetail_django
from tests.app.models import Comment, Note, User
from tests.conftest import connect


@pytest.fixture
async def room():
    async def join(name, token="guest"):
        return (await connect(dovetail_django.server(), token=token, room=name))[1]

    return join


@sync_to_async
def run(work):
    return work()


class TestBroadcasts:
    async def test_sends_the_allowlist_of_a_record_after_a_save(self, room):
        wire = await room("note:1")
        at = datetime.datetime(2026, 12, 11, 9, 30, tzinfo=datetime.UTC)
        await run(lambda: Note.objects.create(pk=1, title="One", secret="s", word_count=3, edited_at=at))
        feed = await wire.next()
        attributes = {"title": "One", "wordCount": 3, "editedAt": "2026-12-11T09:30:00Z"}
        assert feed["ops"] == [
            {"op": "upsert", "document": {"data": {"type": "note", "id": "1", "attributes": attributes}}}
        ]

    async def test_sends_an_update_and_a_delete(self, room):
        note = await run(lambda: Note.objects.create(pk=1, title="One"))
        wire = await room("note:1")
        note.title = "Two"
        await note.asave()
        assert (await wire.next())["ops"][0]["document"]["data"]["attributes"]["title"] == "Two"
        await note.adelete()
        assert (await wire.next())["ops"] == [{"op": "delete", "ref": {"type": "note", "id": "1"}}]

    async def test_waits_for_the_commit_and_sends_nothing_after_a_rollback(self, room):
        wire = await room("note:1")

        def work():
            with pytest.raises(RuntimeError), transaction.atomic():
                Note.objects.create(pk=1, title="One")
                raise RuntimeError("rollback")

        await run(work)
        await run(lambda: Note.objects.create(pk=1, title="Kept"))
        assert (await wire.next())["ops"][0]["document"]["data"]["attributes"]["title"] == "Kept"
        assert wire.frames == []

    async def test_takes_a_method_name_for_the_rooms_and_a_function_for_the_document(self, room):
        ann = await User.objects.acreate(name="ann")
        note = await Note.objects.acreate(pk=1, title="One")
        in_note, in_comments = await room("note:1"), await room("comments")
        comment = await Comment.objects.acreate(note=note, author=ann, body="Hello")
        data = {"type": "remark", "id": str(comment.pk), "attributes": {"body": "Hello"}}
        assert (await in_note.next())["ops"][0]["document"] == {"data": data}
        assert (await in_comments.next())["ops"][0]["document"] == {"data": data}
        await comment.adelete()
        assert (await in_comments.next())["ops"] == [
            {"op": "delete", "ref": {"type": "remark", "id": data["id"]}}
        ]

    def test_needs_an_allowlist_or_a_document(self):
        with pytest.raises(TypeError, match="attributes"):
            dovetail_django.broadcasts(to="rooms")


class TestNotifies:
    async def test_notifies_each_user_after_the_commit_of_a_new_record(self, room, configure):
        configure(AUTHENTICATE=lambda token: {"id": token}, AUTHORIZE=lambda *args: True)
        ann = await User.objects.acreate(name="ann")
        bob = await User.objects.acreate(name="bob")
        note = await Note.objects.acreate(title="One")
        wire = await room(f"user:{bob.pk}", token=str(bob.pk))
        comment = await Comment.objects.acreate(note=note, author=ann, body="Hello")
        notification = (await wire.next())["ops"][0]["document"]["data"]
        assert notification["attributes"]["verb"] == "commented"
        assert notification["relationships"] == {
            "actor": {"data": {"type": "user", "id": str(ann.pk)}},
            "target": {"data": {"type": "note", "id": str(note.pk)}},
        }
        store = dovetail_django.server().notifications
        assert await store.unread_count(str(bob.pk)) == 1
        assert await store.unread_count(str(ann.pk)) == 0
        # A later save of the record does not notify again.
        comment.body = "Changed"
        await comment.asave()
        assert await store.unread_count(str(bob.pk)) == 1


class TestSyncApi:
    def test_publishes_removes_and_notifies_from_sync_code(self):
        cursor = dovetail_django.publish("n", {"data": {"type": "note", "id": "1"}})
        assert cursor.startswith("c")
        assert dovetail_django.remove("n", {"type": "note", "id": "1"}) == f"c{int(cursor[1:]) + 1}"
        user = User.objects.create(name="ann")
        made = dovetail_django.notify(
            user, verb="mentioned", actor={"type": "user", "id": "2"}, target={"type": "note", "id": "1"}
        )
        assert made["attributes"]["verb"] == "mentioned"
        assert dovetail_django.server().notifications is not None
        from dovetail_django.models import Notification

        assert Notification.objects.get().user_id == str(user.pk)

    async def test_refuses_the_sync_functions_in_async_code(self):
        with pytest.raises(RuntimeError, match="apublish"):
            dovetail_django.publish("n", {"data": {"type": "note", "id": "1"}})

    async def test_has_async_functions(self):
        cursor = await dovetail_django.apublish("n", {"data": {"type": "note", "id": "1"}})
        assert await dovetail_django.aremove("n", {"type": "note", "id": "1"}) == f"c{int(cursor[1:]) + 1}"
