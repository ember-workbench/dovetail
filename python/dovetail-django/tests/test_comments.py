import json

import pytest
from asgiref.sync import sync_to_async
from dovetail_sync.comments import Board, CommentError, MemoryCommentStore

import dovetail_django
from dovetail_django import comments
from dovetail_django.asgi import application
from dovetail_django.models import Notification, RecordComment
from tests.app.models import Invoice
from tests.conftest import connect

NOTE = {"type": "note", "id": "1"}
ANA = {"id": "u1", "name": "Ana"}
BEN = {"id": "u2", "name": "Ben"}


@sync_to_async
def run(work):
    return work()


@pytest.fixture(autouse=True)
def signed_in(configure):
    configure(AUTHENTICATE=lambda token: {"id": token, "name": token.upper()}, AUTHORIZE=lambda *args: True)
    yield
    RecordComment.objects.all().delete()


def ops(wire):
    found = [op for frame in wire.frames if frame["type"] == "feed" for op in frame["ops"]]
    wire.frames.clear()
    return found


async def post(app, token, body):
    """A whole request to the comment route. Gives the status and the JSON body."""
    sent = []
    scope = {
        "type": "http",
        "method": "POST",
        "path": "/dovetail/comments",
        "headers": [(b"authorization", f"Bearer {token}".encode())],
        "query_string": b"",
    }

    async def receive():
        return {"type": "http.request", "body": json.dumps(body).encode(), "more_body": False}

    async def send(event):
        sent.append(event)

    await app(scope, receive, send)
    return sent[0]["status"], json.loads(sent[1]["body"])


class TestBoard:
    async def test_has_one_board_for_the_process_with_the_comments_in_the_database(self):
        assert comments.board() is comments.board()
        comment = await comments.acreate(NOTE, ANA, "Looks good")
        assert await RecordComment.objects.acount() == 1
        other = Board(dovetail_django.server(), store=comments.ModelCommentStore())
        assert await other.list(NOTE) == [comment]
        other.stop()

    async def test_keeps_the_changes_of_a_comment_and_gives_the_comments_in_order(self):
        first = await comments.acreate(NOTE, ANA, "One")
        await comments.acreate(NOTE, BEN, "Two", parent_id=first["id"])
        await comments.acreate({"type": "note", "id": "2"}, BEN, "Not here")
        await comments.aedit(first["id"], ANA, "One, changed")
        assert [c["attributes"]["body"] for c in await comments.alist(NOTE)] == ["One, changed", "Two"]
        assert await RecordComment.objects.acount() == 3
        with pytest.raises(CommentError, match="author"):
            await comments.aremove(first["id"], BEN)
        assert (await comments.aresolve(first["id"], BEN))["attributes"]["resolvedAt"] is not None
        assert (await comments.areopen(first["id"], BEN))["attributes"]["resolvedAt"] is None
        assert (await comments.aremove(first["id"], ANA))["attributes"]["body"] == ""

    async def test_takes_its_options_from_the_settings(self, configure):
        store = MemoryCommentStore()
        configure(
            COMMENTS={"STORE": store, "MODERATE": lambda user, comment: user["id"] == "u2", "NOTIFY": False}
        )
        comment = await comments.acreate(NOTE, ANA, "Hi", mentions=["u2"])
        assert store.get(comment["id"]) is not None
        assert (await comments.aremove(comment["id"], BEN))["attributes"]["deletedAt"] is not None
        assert await Notification.objects.acount() == 0

    async def test_notifies_the_user_that_a_comment_mentions(self):
        await comments.acreate(NOTE, ANA, "Hi @Ben", mentions=["u2"])
        row = await Notification.objects.aget(user_id="u2")
        assert row.payload["attributes"]["verb"] == "mentioned"
        assert row.payload["attributes"]["body"] == "Hi @Ben"

    async def test_sends_a_comment_to_the_room_and_to_a_member_that_joins_later(self):
        _, wire = await connect(dovetail_django.server(), token="u9", room="comments:note:1")
        await comments.acreate(NOTE, ANA, "Looks good")
        assert [op["document"]["data"]["type"] for op in ops(wire)] == ["comment"]
        _, late = await connect(dovetail_django.server(), token="u9", room="comments:note:1")
        (op,) = ops(late)
        assert [c["attributes"]["body"] for c in op["document"]["data"]] == ["Looks good"]


class TestModels:
    async def test_names_the_record_of_a_model_by_its_type(self):
        invoice = await Invoice.objects.acreate(number="A1")
        comment = await comments.acreate(invoice, ANA, "Paid?")
        assert comment["relationships"]["target"]["data"] == {"type": "invoice", "id": str(invoice.pk)}
        assert await comments.alist(invoice) == [comment]
        assert comments.room(invoice) == f"comments:invoice:{invoice.pk}"

    async def test_has_functions_for_sync_code(self):
        def work():
            invoice = Invoice.objects.create(number="A2")
            first = comments.create(invoice, ANA, "One")
            comments.create(invoice, BEN, "Two", parent_id=first["id"])
            assert comments.edit(first["id"], ANA, "One!")["attributes"]["body"] == "One!"
            assert comments.resolve(first["id"], BEN)["attributes"]["resolvedAt"] is not None
            assert comments.reopen(first["id"], BEN)["attributes"]["resolvedAt"] is None
            assert comments.remove(first["id"], ANA)["attributes"]["deletedAt"] is not None
            assert [c["attributes"]["body"] for c in comments.list(invoice)] == ["", "Two"]

        await run(work)


class TestEndpoint:
    async def test_serves_the_comments_under_the_path_of_dovetail(self):
        app = application()
        status, body = await post(app, "u1", {"action": "create", "target": NOTE, "body": "First"})
        assert status == 200
        assert body["data"]["attributes"]["authorName"] == "U1"
        id = body["data"]["id"]
        assert (await post(app, "u2", {"action": "edit", "id": id, "body": "Mine"}))[0] == 403
        assert (await post(app, "u1", {"action": "delete", "id": id}))[0] == 200
