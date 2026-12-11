import json

import pytest

from dovetail_sync import comments
from dovetail_sync.asgi import DovetailASGI
from dovetail_sync.comments import Board, CommentError, MemoryCommentStore
from dovetail_sync.server import Server

from .conftest import connect, zero_log
from .test_asgi import request
from .test_locks import Clock, FakeOtel, ops

NOTE = {"type": "note", "id": "1"}
ANA = {"id": "u1", "name": "Ana"}
BEN = {"id": "u2", "name": "Ben"}
CY = {"id": "u3", "name": "Cy"}
USERS = {"u1": ANA, "u2": BEN, "u3": CY}


@pytest.fixture
def clock():
    return Clock()


@pytest.fixture
def forbidden():
    return set()


@pytest.fixture
def server(forbidden):
    return Server(
        authenticate=lambda token: USERS.get(token),
        authorize=lambda user, room, action: (user and user["id"], room, action) not in forbidden,
        allow_anonymous=True,
        feed_log=zero_log(),
        on_warning=lambda message: None,
    )


@pytest.fixture
def make(server, clock):
    def build(**options):
        ids = iter(range(1, 100))
        return Board(server, clock=clock, id=lambda: f"c{next(ids)}", otel=None, **options)

    return build


@pytest.fixture
def board(make):
    return make()


def comment_of(id, author, body, parent=None, **attributes):
    return {
        "type": "comment",
        "id": id,
        "attributes": {
            "body": body,
            "createdAt": "2026-12-11T09:00:00.000Z",
            "editedAt": None,
            "deletedAt": None,
            "resolvedAt": None,
            "authorName": author["name"],
            "mentions": [],
            "traceparent": None,
            **attributes,
        },
        "relationships": {
            "author": {"data": {"type": "user", "id": author["id"]}},
            "target": {"data": NOTE},
            "parent": {"data": {"type": "comment", "id": parent} if parent else None},
        },
    }


async def notified(server, user):
    page = server.notifications.list(user)
    return [(n["attributes"]["verb"], n["attributes"].get("commentId")) for n in reversed(page["data"])]


class TestContract:
    def test_has_a_type_a_limit_and_a_room_for_each_record(self):
        assert comments.TYPE == "comment"
        assert comments.MAX_BODY == 10_000
        assert comments.room({"type": "note", "id": 7}) == "comments:note:7"
        with pytest.raises(ValueError, match="type and an id"):
            comments.room({"type": "", "id": "1"})


class TestBoard:
    async def test_stores_a_comment_and_sends_it_to_the_comment_room(self, server, board):
        _, wire, _ = await connect(server, "u2", "comments:note:1")
        comment = await board.create(target=NOTE, author=ANA, body="  Looks good  ")
        assert comment == comment_of("c1", ANA, "Looks good")
        assert ops(wire) == [{"op": "upsert", "document": {"data": comment}}]
        assert await board.list(NOTE) == [comment]

    async def test_refuses_an_empty_body_and_a_body_that_is_too_long(self, board):
        with pytest.raises(CommentError, match="empty"):
            await board.create(target=NOTE, author=ANA, body="   ")
        with pytest.raises(CommentError, match="10000") as error:
            await board.create(target=NOTE, author=ANA, body="x" * 10_001)
        assert error.value.status == 422

    async def test_puts_a_reply_in_the_thread_of_its_parent(self, board):
        await board.create(target=NOTE, author=ANA, body="First")
        reply = await board.create(target=NOTE, author=BEN, body="Yes", parent_id="c1")
        assert reply["relationships"]["parent"]["data"] == {"type": "comment", "id": "c1"}
        deep = await board.create(target=NOTE, author=ANA, body="Ok", parent_id="c2")
        assert deep["relationships"]["parent"]["data"] == {"type": "comment", "id": "c1"}
        with pytest.raises(CommentError, match="parent"):
            await board.create(target=NOTE, author=ANA, body="x", parent_id="none")
        with pytest.raises(CommentError, match="parent"):
            await board.create(target={"type": "note", "id": "2"}, author=ANA, body="x", parent_id="c1")

    async def test_lets_the_author_change_the_body_and_no_other_user(self, server, board, clock):
        await board.create(target=NOTE, author=ANA, body="First")
        _, wire, _ = await connect(server, "u2", "comments:note:1")
        ops(wire)
        clock.tick(60)
        edited = await board.edit("c1", ANA, "First, with a fix")
        assert edited == comment_of("c1", ANA, "First, with a fix", editedAt="2026-12-11T09:01:00.000Z")
        assert ops(wire) == [{"op": "upsert", "document": {"data": edited}}]
        with pytest.raises(CommentError, match="author") as error:
            await board.edit("c1", BEN, "Mine")
        assert error.value.status == 403
        with pytest.raises(CommentError, match="no such comment") as error:
            await board.edit("none", ANA, "x")
        assert error.value.status == 404
        with pytest.raises(CommentError, match="empty"):
            await board.edit("c1", ANA, " ")

    async def test_deletes_a_comment_the_body_goes_and_the_comment_keeps_its_place(self, board, clock):
        await board.create(target=NOTE, author=ANA, body="A secret", mentions=["u2"])
        clock.tick(1)
        with pytest.raises(CommentError, match="author"):
            await board.remove("c1", BEN)
        deleted = await board.remove("c1", ANA)
        assert deleted == comment_of("c1", ANA, "", deletedAt="2026-12-11T09:00:01.000Z")
        assert await board.list(NOTE) == [deleted]
        with pytest.raises(CommentError, match="deleted"):
            await board.edit("c1", ANA, "Again")

    async def test_lets_a_moderator_delete_the_comment_of_another_user(self, make):
        board = make(can_moderate=lambda user, comment: user["id"] == "u3")
        await board.create(target=NOTE, author=ANA, body="First")
        with pytest.raises(CommentError, match="author"):
            await board.remove("c1", BEN)
        assert (await board.remove("c1", CY))["attributes"]["deletedAt"] is not None

    async def test_resolves_and_opens_a_thread_at_its_first_comment(self, board, clock):
        await board.create(target=NOTE, author=ANA, body="First")
        await board.create(target=NOTE, author=BEN, body="Reply", parent_id="c1")
        clock.tick(5)
        assert (await board.resolve("c1", BEN))["attributes"]["resolvedAt"] == "2026-12-11T09:00:05.000Z"
        assert (await board.reopen("c1", ANA))["attributes"]["resolvedAt"] is None
        with pytest.raises(CommentError, match="first comment"):
            await board.resolve("c2", ANA)

    async def test_notifies_for_a_mention_and_for_a_reply(self, server, board):
        await board.create(target=NOTE, author=ANA, body="Hi @Ben", mentions=["u2", "u1", "u2"])
        page = server.notifications.list("u2")
        (notification,) = page["data"]
        assert notification["attributes"]["body"] == "Hi @Ben"
        assert notification["attributes"]["actorName"] == "Ana"
        assert notification["relationships"] == {
            "actor": {"data": {"type": "user", "id": "u1"}},
            "target": {"data": NOTE},
        }
        assert await notified(server, "u1") == []
        await board.create(target=NOTE, author=CY, body="Yes @Ben", parent_id="c1", mentions=["u2"])
        assert await notified(server, "u2") == [("mentioned", "c1"), ("mentioned", "c2")]
        assert await notified(server, "u1") == [("replied", "c2")]
        await board.create(target=NOTE, author=ANA, body="Me again", parent_id="c1")
        assert await notified(server, "u1") == [("replied", "c2")]

    async def test_sends_no_notification_when_the_host_says_so(self, server, make):
        await make(notify=False).create(target=NOTE, author=ANA, body="Hi", mentions=["u2"])
        assert await notified(server, "u2") == []

    async def test_gives_the_comments_of_a_record_to_a_member_that_joins(self, server, board, clock):
        one = await board.create(target=NOTE, author=ANA, body="One")
        clock.tick(1)
        two = await board.create(target=NOTE, author=BEN, body="Two")
        await board.create(target={"type": "note", "id": 2}, author=BEN, body="Other")
        _, wire, _ = await connect(server, "u2", "comments:note:1")
        assert ops(wire) == [{"op": "upsert", "document": {"data": [one, two]}}]
        _, other, _ = await connect(server, "u2", "comments:note:9")
        assert ops(other) == []
        board.stop()
        _, late, _ = await connect(server, "u2", "comments:note:1")
        assert ops(late) == []

    async def test_takes_users_that_are_objects_and_a_shared_store(self, make):
        class User:
            id = 7
            name = "Cy"

        store = MemoryCommentStore()
        one, two = make(store=store), make(store=store)
        comment = await one.create(target=NOTE, author=User(), body="Hi", id="x1")
        assert comment["relationships"]["author"]["data"] == {"type": "user", "id": "7"}
        assert comment["attributes"]["authorName"] == "Cy"
        assert await two.list(NOTE) == [comment]


class TestOpenTelemetry:
    async def test_keeps_the_trace_on_the_comment_and_makes_a_span_with_ids_only(self, server, clock):
        otel = FakeOtel()
        board = Board(server, clock=clock, id=lambda: "c1", otel=otel)
        comment = await board.create(target=NOTE, author=ANA, body="A secret")
        assert comment["attributes"]["traceparent"] == "00-aaaa-bbbb-01"
        await board.remove("c1", ANA)
        ids = {"dovetail.comment.id": "c1", "dovetail.comment.target": "note:1"}
        assert otel.spans == [
            {"name": "comment create", "attributes": ids},
            {"name": "comment delete", "attributes": ids},
        ]


class TestEndpoint:
    @pytest.fixture
    def post(self, server, board):
        app = DovetailASGI(server, socketio=False, comments=board)

        async def send(token, body, method="POST"):
            headers = {"authorization": f"Bearer {token}"} if token else {}
            text = body if isinstance(body, bytes) else json.dumps(body).encode()
            return await request(app, method, "/comments", body=text, headers=headers)

        return send

    async def test_writes_changes_resolves_and_deletes_for_the_user_of_the_token(self, post):
        created = {"action": "create", "target": NOTE, "body": "First"}
        assert await post("u1", created) == (200, {"data": comment_of("c1", ANA, "First")})
        reply = {"action": "create", "target": NOTE, "body": "Re", "parentId": "c1", "mentions": ["u1"]}
        assert (await post("u2", reply))[1]["data"]["id"] == "c2"
        edit = await post("u1", {"action": "edit", "id": "c1", "body": "Second"})
        assert edit[1]["data"]["attributes"]["body"] == "Second"
        assert (await post("u2", {"action": "resolve", "id": "c1"}))[0] == 200
        assert (await post("u2", {"action": "reopen", "id": "c1"}))[0] == 200
        assert (await post("u1", {"action": "delete", "id": "c1"}))[1]["data"]["attributes"]["body"] == ""

    async def test_answers_403_to_a_user_that_is_not_the_author_and_404_for_no_comment(self, post):
        await post("u1", {"action": "create", "target": NOTE, "body": "First"})
        assert await post("u2", {"action": "edit", "id": "c1", "body": "Mine"}) == (
            403,
            {"errors": [{"status": "403", "title": "Only the author can change this comment"}]},
        )
        assert (await post("u2", {"action": "delete", "id": "c1"}))[0] == 403
        assert (await post("u1", {"action": "edit", "id": "none", "body": "x"}))[0] == 404

    async def test_refuses_a_request_with_no_user_or_with_no_right_to_write(self, post, forbidden):
        forbidden.add(("u2", "comments:note:1", "write"))
        create = {"action": "create", "target": NOTE, "body": "x"}
        assert (await post(None, create))[0] == 401
        assert (await post("bad", create))[0] == 401
        assert (await post("u2", create))[0] == 403
        assert (await post("u1", create))[0] == 200
        assert (await post("u2", {"action": "resolve", "id": "c1"}))[0] == 403

    async def test_refuses_a_request_that_is_not_valid(self, post):
        assert (await post("u1", b"{"))[0] == 400
        assert (await post("u1", b"\xff"))[0] == 400
        assert (await post("u1", {"action": "shout", "target": NOTE, "body": "x"}))[0] == 400
        assert (await post("u1", {"action": "create", "target": {"type": "note"}, "body": "x"}))[0] == 400
        assert (await post("u1", {"action": "create", "target": NOTE}))[0] == 400
        assert (await post("u1", {"action": "create", "target": NOTE, "body": "x", "mentions": "u2"}))[
            0
        ] == 400
        assert (await post("u1", {"action": "edit", "body": "x"}))[0] == 400
        assert (await post("u1", {"action": "create", "target": NOTE, "body": "  "}))[0] == 422
        assert (await post("u1", {"action": "create", "target": NOTE, "body": "x" * 50_000}))[0] == 413
        assert (await post("u1", {"action": "create", "target": NOTE, "body": "x", "parentId": "no"}))[
            0
        ] == 422
        assert (await post("u1", {"action": "create", "target": NOTE, "body": "x"}, method="GET"))[0] == 405

    async def test_has_no_comment_route_with_no_board(self, server):
        app = DovetailASGI(server, socketio=False)
        assert (await request(app, "POST", "/comments", body=b"{}"))[0] == 404
