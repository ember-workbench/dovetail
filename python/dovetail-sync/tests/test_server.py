import asyncio
import base64

import pytest

from dovetail_sync.server import LocalFanout, Server
from dovetail_sync.stores import MemoryDocPersistence, MemoryFeedLog, MemoryNotificationStore

from .conftest import Wire, connect, note, send, zero_log


class TestHello:
    async def test_answers_with_welcome_the_version_a_session_and_the_user(self, server):
        _, _, welcome = await connect(server, "u1")
        assert welcome["type"] == "welcome"
        assert welcome["version"] == 1
        assert welcome["user"] == {"id": "u1"}
        assert welcome["session"].startswith("s-")

    async def test_refuses_a_bad_token_does_not_show_it_and_closes(self, server):
        session, wire, error = await connect(server, "bad")
        assert (error["type"], error["code"]) == ("error", "unauthorized")
        assert "bad" not in str(error)
        assert wire.closed[0] == 1008
        assert not session.is_open

    async def test_refuses_a_missing_or_blank_token_before_it_calls_authenticate(self):
        calls = []

        def authenticate(token):
            calls.append(token)
            return {"id": "u1"}

        s = Server(authenticate=authenticate, on_warning=lambda message: None)
        for token in (None, "", "   "):
            _, wire, error = await connect(s, token)
            assert error["code"] == "unauthorized"
            assert wire.closed[0] == 1008
        assert await s.authenticate(None) is None
        assert await s.authenticate(" ") is None
        assert calls == []

    async def test_gives_a_missing_token_to_authenticate_with_allow_anonymous(self):
        s = Server(
            authenticate=lambda token: {"id": token or "anonymous"},
            allow_anonymous=True,
            on_warning=lambda message: None,
        )
        _, _, welcome = await connect(s, None)
        assert welcome["user"] == {"id": "anonymous"}

    async def test_takes_a_coroutine_function_as_a_hook(self):
        async def authenticate(token):
            return {"id": token}

        async def authorize(user, room, action):
            return room != "secret"

        s = Server(authenticate=authenticate, authorize=authorize)
        session, wire, welcome = await connect(s, "u1")
        assert welcome["user"] == {"id": "u1"}
        await send(session, {"type": "join", "id": "j1", "room": "secret"})
        assert wire.next()["code"] == "forbidden"

    async def test_reads_the_id_of_a_user_object(self):
        class User:
            id = 7

        s = Server(authenticate=lambda token: User(), on_warning=lambda message: None)
        _, _, welcome = await connect(s, "t")
        assert welcome["user"] == {"id": "7"}

    async def test_answers_a_frame_that_is_not_text_with_an_error_and_does_not_raise(self, server):
        wire = Wire()
        session = server.connect(wire)
        await session.receive(b"\xff\xfe")
        assert wire.next()["code"] == "invalid-message"
        await session.receive('{"type":"hello","versions":[1],"token":"\\ud800"}')
        assert wire.next()["code"] == "invalid-message"

    async def test_refuses_a_hello_with_no_common_version(self, server):
        wire = Wire()
        await send(server.connect(wire), {"type": "hello", "versions": [99]})
        assert wire.next()["code"] == "unsupported-version"
        assert wire.closed == (1002, "unsupported version")

    async def test_needs_hello_first_and_once(self, server):
        wire = Wire()
        session = server.connect(wire)
        await send(session, {"type": "ping", "id": "p1"})
        error = wire.next()
        assert (error["ref"], error["code"]) == ("p1", "invalid-message")
        await session.receive("{nope")
        assert wire.next()["code"] == "invalid-message"
        await send(session, {"type": "hello", "versions": [1], "token": "u"})
        wire.next()
        await send(session, {"type": "hello", "versions": [1], "token": "u"})
        assert wire.next()["code"] == "invalid-message"
        await send(session, {"type": "ping", "id": "p2"})
        assert wire.next() == {"type": "pong", "ref": "p2"}


class TestRoomsAndTheStoreFeed:
    async def test_acks_a_write_with_the_cursor_and_feeds_the_other_members_only(self, server):
        a, wa, _ = await connect(server, room="note:1")
        _, wb, _ = await connect(server, room="note:1")
        await send(a, {"type": "write", "id": "w1", "room": "note:1", "op": note("Plan")})
        assert wa.next() == {"type": "ack", "ref": "w1", "cursor": "c1"}
        assert wb.next() == {"type": "feed", "room": "note:1", "cursor": "c1", "ops": [note("Plan")]}
        assert wa.frames == []

    async def test_refuses_a_write_to_a_room_that_is_not_joined_and_a_forbidden_join(self):
        s = Server(authorize=lambda user, room, action: room != "secret")
        session, wire, _ = await connect(s)
        await send(session, {"type": "write", "id": "w1", "room": "x", "op": note("a")})
        error = wire.next()
        assert (error["ref"], error["code"]) == ("w1", "not-joined")
        await send(session, {"type": "join", "id": "j1", "room": "secret"})
        error = wire.next()
        assert (error["ref"], error["code"]) == ("j1", "forbidden")
        assert session.rooms == set()

    async def test_lets_a_room_guard_decide_a_room_before_the_authorize_hook(self):
        asked = []

        def authorize(user, room, action):
            asked.append(room)
            return True

        s = Server(authenticate=lambda token: {"id": token}, authorize=authorize)

        async def rule(user, room, action):
            if not room.startswith("desk:"):
                return None
            return action == "join" and user is not None and user["id"] == "agent"

        stop = s.guard(rule)
        assert await s.allows({"id": "agent"}, "desk:1", "join") is True
        assert await s.allows({"id": "agent"}, "desk:1", "write") is False
        assert await s.allows({"id": "u1"}, "desk:1", "join") is False
        assert asked == []
        assert await s.allows({"id": "u1"}, "note:1", "join") is True
        assert asked == ["note:1"]
        assert await s.allows({"id": "agent"}, "user:u2", "join") is False
        session, wire, _ = await connect(s, "u1")
        await send(session, {"type": "join", "id": "j1", "room": "desk:1"})
        error = wire.next()
        assert (error["ref"], error["code"]) == ("j1", "forbidden")
        stop()
        assert await s.allows({"id": "u1"}, "desk:1", "join") is True

    async def test_lets_a_room_guard_refuse_a_room_when_the_host_has_no_authorize_hook(self):
        s = Server()
        s.guard(lambda user, room, action: False if room == "desk" else None)
        assert await s.allows(None, "desk", "join") is False
        assert await s.allows(None, "note:1", "join") is True

    async def test_lets_a_user_join_only_the_own_per_user_room(self, server):
        a, wa, _ = await connect(server, "u1")
        await send(a, {"type": "join", "id": "j1", "room": "user:u2"})
        assert wa.next()["code"] == "forbidden"
        await send(a, {"type": "join", "id": "j2", "room": "user:u1"})
        assert wa.next()["type"] == "ack"

    async def test_sends_the_reject_of_handle_write_and_acks_with_its_document(self):
        document = {"data": {"type": "note", "id": "1", "attributes": {"title": "S"}}}

        def handle_write(write):
            if not write["op"]["document"]["data"]["attributes"]["title"]:
                return {"ok": False, "status": 422, "errors": [{"title": "Invalid"}]}
            return {"ok": True, "document": document}

        s = Server(feed_log=zero_log(), handle_write=handle_write)
        session, wire, _ = await connect(s, room="n")
        await send(session, {"type": "write", "id": "w1", "room": "n", "op": note("")})
        assert wire.next() == {"type": "reject", "ref": "w1", "status": 422, "errors": [{"title": "Invalid"}]}
        await send(session, {"type": "write", "id": "w2", "room": "n", "op": note("x")})
        assert wire.next() == {"type": "ack", "ref": "w2", "cursor": "c1", "document": document}

    async def test_answers_an_exception_of_a_hook_with_a_safe_internal_error(self):
        errors = []

        def handle_write(write):
            raise RuntimeError("db password hunter2")

        s = Server(handle_write=handle_write, on_error=errors.append)
        session, wire, _ = await connect(s, room="n")
        await send(session, {"type": "write", "id": "w1", "room": "n", "op": note("x")})
        error = wire.next()
        assert (error["ref"], error["code"]) == ("w1", "internal")
        assert "hunter2" not in str(error)
        assert len(errors) == 1

    async def test_publishes_host_changes_and_replays_the_feed_after_since(self, server):
        a, wa, _ = await connect(server, room="note:1")
        assert await server.publish("note:1", note("One")["document"]) == "c1"
        assert await server.remove("note:1", {"type": "note", "id": "2"}) == "c2"
        assert wa.next()["cursor"] == "c1"
        assert wa.next()["cursor"] == "c2"
        await send(a, {"type": "join", "id": "j2", "room": "note:1", "since": "c1"})
        assert wa.next() == {"type": "ack", "ref": "j2", "cursor": "c2"}
        feed = wa.next()
        assert feed["cursor"] == "c2"
        assert feed["ops"] == [{"op": "delete", "ref": {"type": "note", "id": "2"}}]

    async def test_refuses_a_notification_outside_the_per_user_room(self, server):
        fake = {
            "type": "notification",
            "id": "n1",
            "attributes": {
                "verb": "x",
                "createdAt": "2026-12-03T10:00:00.000Z",
                "readAt": None,
                "seenAt": None,
            },
            "relationships": {
                "actor": {"data": {"type": "user", "id": "u9"}},
                "target": {"data": {"type": "note", "id": "1"}},
            },
        }
        a, wa, _ = await connect(server, room="note:1")
        op = {"op": "upsert", "document": {"data": fake}}
        await send(a, {"type": "write", "id": "w1", "room": "note:1", "op": op})
        reject = wa.next()
        assert (reject["type"], reject["ref"], reject["status"]) == ("reject", "w1", 403)
        included = {"data": note("x")["document"]["data"], "included": [fake]}
        await send(
            a, {"type": "write", "id": "w2", "room": "note:1", "op": {"op": "upsert", "document": included}}
        )
        assert wa.next()["status"] == 403
        with pytest.raises(ValueError, match="per-user room"):
            await server.publish("note:1", {"data": fake})

    async def test_gives_the_write_id_to_handle_write(self):
        writes = []

        def handle_write(write):
            writes.append(write)
            return {"ok": True}

        s = Server(handle_write=handle_write)
        session, _, _ = await connect(s, room="n")
        await send(session, {"type": "write", "id": "w1", "room": "n", "op": note("x")})
        assert (writes[0]["id"], writes[0]["room"], writes[0]["session"]) == ("w1", "n", session.id)

    async def test_refuses_to_publish_a_document_that_is_not_valid(self, server):
        with pytest.raises(ValueError, match=r"data\.id"):
            await server.publish("n", {"data": {"type": "note"}})

    async def test_limits_the_rooms_of_one_connection(self):
        s = Server(limits={"max_rooms": 1})
        session, wire, _ = await connect(s, room="a")
        await send(session, {"type": "join", "id": "j2", "room": "b"})
        error = wire.next()
        assert (error["ref"], error["code"]) == ("j2", "rate-limited")
        await send(session, {"type": "join", "id": "j3", "room": "a"})
        assert wire.next()["type"] == "ack"

    async def test_a_join_that_fails_does_not_add_the_room(self):
        class BrokenFanout(LocalFanout):
            async def join(self, session, room, ready):
                if room == "a":
                    raise RuntimeError("the broker is down")
                await super().join(session, room, ready)

        s = Server(fanout=BrokenFanout(), limits={"max_rooms": 1})
        session, wire, _ = await connect(s)
        await send(session, {"type": "join", "id": "j1", "room": "a"})
        assert wire.next()["code"] == "internal"
        await send(session, {"type": "write", "id": "w", "room": "a", "op": note("x")})
        assert wire.next()["code"] == "not-joined"
        await send(session, {"type": "join", "id": "j2", "room": "b"})
        assert wire.next()["type"] == "ack"

    async def test_forgets_a_failed_join_also_when_the_leave_raises_and_keeps_a_joined_room(self):
        class BrokenFanout(LocalFanout):
            down = False

            async def join(self, session, room, ready):
                await super().join(session, room, ready)
                if self.down:
                    raise RuntimeError("the broker is down")

            async def leave(self, session, room):
                raise RuntimeError("the broker is down")

        errors, fanout = [], BrokenFanout()
        s = Server(fanout=fanout, on_error=errors.append)
        session, wire, _ = await connect(s, room="a")
        fanout.down = True
        for room in ("a", "b"):
            await send(session, {"type": "join", "id": "j", "room": room})
            assert [wire.next()["type"], wire.next()["type"]] == ["ack", "error"]
        assert session.rooms == {"a"}
        assert len(errors) == 3

    async def test_leaves_the_fanout_also_when_the_awareness_relay_raises(self):
        class BrokenFanout(LocalFanout):
            down = False

            async def deliver(self, room, message, exclude=None):
                if self.down:
                    raise RuntimeError("the broker is down")

        fanout = BrokenFanout()
        s = Server(fanout=fanout)
        session, _, _ = await connect(s, room="a")
        await send(session, {"type": "awareness", "room": "a", "state": {"x": 1}})
        fanout.down = True
        await session.closed()
        assert (len(fanout), s.awareness_rooms) == (0, 0)

    async def test_acks_a_join_with_no_reset_when_no_op_came_after_since(self, server):
        await server.publish("n", note("x")["document"])
        session, wire, _ = await connect(server)
        await send(session, {"type": "join", "id": "j", "room": "n", "since": "c1"})
        assert wire.frames == [{"type": "ack", "ref": "j", "cursor": "c1"}]

    async def test_takes_a_write_when_handle_write_gives_nothing(self):
        session, wire, _ = await connect(
            Server(handle_write=lambda write: None, feed_log=zero_log()), room="n"
        )
        await send(session, {"type": "write", "id": "w", "room": "n", "op": note("x")})
        assert wire.next() == {"type": "ack", "ref": "w", "cursor": "c1"}

    async def test_leaves_a_room(self, server):
        a, wa, _ = await connect(server, room="n")
        await send(a, {"type": "leave", "id": "l", "room": "n"})
        assert wa.next() == {"type": "ack", "ref": "l"}
        await server.publish("n", note("x")["document"])
        assert wa.frames == []


class TestCursorsAndReset:
    async def test_sends_the_snapshot_of_a_room_after_the_ack_of_a_join_with_no_since(self):
        server = Server(
            authenticate=lambda token: {"id": token},
            authorize=lambda *args: True,
            limits={"max_ops": 2},
            feed_log=MemoryFeedLog(clock=lambda: 0),
        )
        seen = []

        def first(room, user):
            seen.append((room, user and user["id"]))
            return [{"data": {"type": "job", "id": id}} for id in "abc"] if room == "job:1" else []

        async def second(room, user):
            return [{"data": {"type": "job", "id": "d"}}] if room == "job:1" else None

        stop = server.snapshot(first)
        server.snapshot(second)
        await server.publish("job:1", {"data": {"type": "job", "id": "a"}})
        a, wa, _ = await connect(server, token="u1")
        await send(a, {"type": "join", "id": "j1", "room": "job:1"})
        assert wa.next() == {"type": "ack", "ref": "j1", "cursor": "c1"}
        feeds = [wa.next(), wa.next()]
        assert all(feed["type"] == "feed" and feed["cursor"] == "c1" for feed in feeds)
        assert [op["document"]["data"]["id"] for feed in feeds for op in feed["ops"]] == list("abcd")
        assert seen == [("job:1", "u1")]
        # A room with no snapshot gets no feed.
        await send(a, {"type": "join", "id": "j2", "room": "note:1"})
        assert wa.next()["ref"] == "j2"
        assert wa.frames == []
        # A provider that is removed gives nothing more.
        stop()
        await send(a, {"type": "join", "id": "j3", "room": "job:1"})
        wa.next()
        assert [op["document"]["data"]["id"] for op in wa.next()["ops"]] == ["d"]

    async def test_sends_a_change_that_comes_during_the_snapshot_read_after_the_snapshot(self):
        server = Server(feed_log=MemoryFeedLog(clock=lambda: 0))

        async def provider(room, user):
            if room != "lock:1":
                return []
            # The provider read the lock, and then the lock ended before the snapshot went out.
            await server.remove("lock:1", {"type": "lock", "id": "a"})
            return [{"data": {"type": "lock", "id": "a"}}]

        server.snapshot(provider)
        a, wa, _ = await connect(server)
        await send(a, {"type": "join", "id": "j1", "room": "lock:1"})
        assert wa.next()["ref"] == "j1"
        # The old state first, then the change: the member ends with the newest state.
        assert [op["op"] for op in wa.next()["ops"]] == ["upsert"]
        assert [op["op"] for op in wa.next()["ops"]] == ["delete"]
        # A later change goes out at once.
        await server.publish("lock:1", {"data": {"type": "lock", "id": "c"}})
        assert [op["op"] for op in wa.next()["ops"]] == ["upsert"]

    async def test_keeps_the_changes_for_the_first_join_when_the_room_is_joined_again(self):
        class LateFanout(LocalFanout):
            """It calls ``ready`` in a task, so two joins of one room read at the same time."""

            def __init__(self):
                super().__init__()
                self.tasks = []

            async def join(self, session, room, ready):
                async def started():
                    self.tasks.append(asyncio.create_task(ready()))

                await super().join(session, room, started)

        fanout = LateFanout()
        server = Server(fanout=fanout, feed_log=MemoryFeedLog(clock=lambda: 0))
        reads = []

        async def provider(room, user):
            reads.append(asyncio.Event())
            await reads[-1].wait()
            return [{"data": {"type": "job", "id": "old"}}]

        def sent(id, cursor):
            ops = [{"op": "upsert", "document": {"data": {"type": "job", "id": id}}}]
            return {"type": "feed", "room": "job:1", "cursor": cursor, "ops": ops}

        server.snapshot(provider)
        a, wa, _ = await connect(server)
        for id in ("j1", "j2"):
            await send(a, {"type": "join", "id": id, "room": "job:1"})
            while len(reads) < len(fanout.tasks):
                await asyncio.sleep(0)
        assert [wa.next()["ref"], wa.next()["ref"]] == ["j1", "j2"]
        first, second = fanout.tasks
        await server.publish("job:1", {"data": {"type": "job", "id": "b"}})
        # The second join ends first. The change waits, because the first snapshot can be older.
        reads[1].set()
        await second
        assert wa.next() == sent("old", "c0")
        await server.publish("job:1", {"data": {"type": "job", "id": "c"}})
        assert wa.frames == []
        reads[0].set()
        await first
        assert wa.frames == [sent("old", "c0"), sent("b", "c1"), sent("c", "c2")]

    async def test_sends_the_snapshot_after_a_reset_and_not_after_a_replay(self):
        server = Server(feed_log=MemoryFeedLog(clock=lambda: 0))
        server.snapshot(lambda room, user: [{"data": {"type": "job", "id": "a"}}])
        a, wa, _ = await connect(server, room="job:1")
        assert wa.next()["cursor"] == "c0"
        await server.publish("job:1", {"data": {"type": "job", "id": "b"}})
        wa.next()
        await send(a, {"type": "join", "id": "j2", "room": "job:1", "since": "c1"})
        assert wa.next() == {"type": "ack", "ref": "j2", "cursor": "c1"}
        assert wa.frames == []
        await send(a, {"type": "join", "id": "j3", "room": "job:1", "since": "c9"})
        assert wa.next() == {"type": "ack", "ref": "j3", "cursor": "c1", "reset": True}
        assert wa.next()["cursor"] == "c1"

    async def test_reports_a_snapshot_provider_that_raises_and_sends_the_other_snapshots(self):
        errors = []
        server = Server(on_error=errors.append)

        def bad(room, user):
            raise RuntimeError("hunter2")

        server.snapshot(bad)
        server.snapshot(lambda room, user: [{"data": {"type": "job", "id": "a"}}])
        _, wa, _ = await connect(server, room="job:1")
        assert len(wa.next()["ops"]) == 1
        assert len(errors) == 1

    async def test_answers_a_join_with_reset_when_it_cannot_replay_after_since(self):
        s = Server(feed_log=MemoryFeedLog(history=2, clock=lambda: 0))
        a, w, _ = await connect(s)
        await send(a, {"type": "join", "id": "j1", "room": "n", "since": "c5"})
        assert w.next() == {"type": "ack", "ref": "j1", "cursor": "c0", "reset": True}
        for index in range(3):
            await s.publish("n", note(f"v{index}")["document"])
        w.frames.clear()
        await send(a, {"type": "join", "id": "j2", "room": "n", "since": "c0"})
        assert w.next() == {"type": "ack", "ref": "j2", "cursor": "c3", "reset": True}
        await send(a, {"type": "join", "id": "j3", "room": "n", "since": "c1"})
        assert w.next() == {"type": "ack", "ref": "j3", "cursor": "c3"}
        feed = w.next()
        assert (feed["type"], feed["cursor"]) == ("feed", "c3")
        await send(a, {"type": "join", "id": "j4", "room": "n", "since": "x7"})
        ack = w.next()
        assert (ack["ref"], ack["reset"]) == ("j4", True)
        assert w.frames == []

    def test_starts_the_cursors_of_a_room_after_each_cursor_of_an_earlier_process(self):
        before = MemoryFeedLog(clock=lambda: 0.005)
        assert before.append("n", [{}, {}]) == "c5002"
        after = MemoryFeedLog(clock=lambda: 0.006)
        assert after.append("n", [{}, {}, {}]) == "c6003"
        assert after.since("n", 5002) is None
        assert [seq for seq, _ in after.since("n", 6001)] == [6002, 6003]

    def test_limits_the_feed_history_in_bytes_and_does_not_keep_a_room_that_it_only_read(self):
        log = MemoryFeedLog(history_bytes=300, clock=lambda: 0)
        for _ in range(5):
            log.append("n", [note("x" * 100)])
        assert log.since("n", 0) is None
        assert [seq for seq, _ in log.since("n", 4)] == [5]
        log.cursor("other")
        log.since("other", 0)
        assert len(log) == 1

    async def test_sends_the_feed_after_since_in_messages_of_max_ops(self):
        s = Server(feed_log=zero_log(), limits={"max_ops": 2})
        for index in range(5):
            await s.publish("n", note(str(index))["document"])
        a, w, _ = await connect(s)
        await send(a, {"type": "join", "id": "j", "room": "n", "since": "c0"})
        assert w.next()["cursor"] == "c5"
        assert [(feed["cursor"], len(feed["ops"])) for feed in w.frames] == [("c2", 2), ("c4", 2), ("c5", 1)]


class TestMemoryLimits:
    async def test_refuses_a_doc_update_over_max_doc_bytes_with_too_large(self):
        s = Server(docs=MemoryDocPersistence(max_doc_bytes=6))
        session, wire, _ = await connect(s, room="n")
        await send(session, {"type": "doc-update", "room": "n", "doc": "d", "update": "AAEC"})
        await send(session, {"type": "doc-update", "room": "n", "doc": "d", "update": "AAED"})
        error = wire.frames[-1]
        assert (error["type"], error["code"]) == ("error", "too-large")

    async def test_does_not_keep_rooms_or_users_that_it_only_read(self):
        fanout = LocalFanout()
        s = Server(fanout=fanout)
        session, _, _ = await connect(s, room="n")
        await send(session, {"type": "awareness", "room": "n", "state": None})
        await send(session, {"type": "leave", "id": "l", "room": "n"})
        await fanout.deliver("other", {"type": "pong", "ref": "p"})
        assert len(fanout) == 0
        assert s.awareness_rooms == 0
        store = MemoryNotificationStore()
        store.list("nobody")
        store.unread_count("nobody")
        store.mark_all_read("nobody", "2026-12-03T10:00:00Z")
        assert store.users == 0


class TestDocs:
    async def test_relays_updates_with_the_origin_and_answers_step_1_with_the_stored_updates(self, server):
        a, wa, _ = await connect(server, room="n")
        b, wb, _ = await connect(server, room="n")
        await send(b, {"type": "doc-sync", "room": "n", "doc": "body", "step": 1, "stateVector": ""})
        assert wb.next() == {"type": "doc-sync", "room": "n", "doc": "body", "step": 2, "update": ""}
        await send(a, {"type": "doc-update", "room": "n", "doc": "body", "update": "AAEC"})
        await send(a, {"type": "doc-sync", "room": "n", "doc": "body", "step": 2, "update": "AAED"})
        relay = {"type": "doc-update", "room": "n", "doc": "body", "origin": a.id}
        assert wb.next() == {**relay, "update": "AAEC"}
        assert wb.next() == {**relay, "update": "AAED"}
        assert wa.frames == []
        await send(b, {"type": "doc-sync", "room": "n", "doc": "body", "step": 1, "stateVector": ""})
        assert [frame["update"] for frame in wb.frames] == ["AAEC", "AAED"]

    async def test_refuses_a_doc_update_and_a_step_2_that_authorize_does_not_allow_as_a_write(self):
        s = Server(authorize=lambda user, room, action: action == "join")
        refusal = {"code": "forbidden", "room": "n", "doc": "d"}
        a, wa, _ = await connect(s, room="n")
        b, wb, _ = await connect(s, room="n")
        await send(a, {"type": "doc-update", "room": "n", "doc": "d", "update": "AAEC"})
        assert refusal.items() <= wa.next().items()
        await send(a, {"type": "doc-sync", "room": "n", "doc": "d", "step": 2, "update": "AAEC"})
        assert refusal.items() <= wa.next().items()
        assert wb.frames == []
        await send(b, {"type": "doc-sync", "room": "n", "doc": "d", "step": 1, "stateVector": ""})
        assert wb.next()["update"] == ""

    async def test_refuses_an_update_that_validate_update_refuses(self):
        seen = []

        def validate_update(update, context):
            seen.append((update, context["room"], context["doc"]))
            return update != b"\x00\x01\x03"

        s = Server(validate_update=validate_update)
        a, wa, _ = await connect(s, room="n")
        _, wb, _ = await connect(s, room="n")
        await send(a, {"type": "doc-update", "room": "n", "doc": "d", "update": "AAED"})
        assert wa.next()["code"] == "invalid-message"
        assert wb.frames == []
        await send(a, {"type": "doc-update", "room": "n", "doc": "d", "update": "AAEC"})
        assert wb.next()["update"] == "AAEC"
        assert seen == [(b"\x00\x01\x03", "n", "d"), (b"\x00\x01\x02", "n", "d")]

    async def test_takes_only_true_from_validate_update_and_does_not_merge_one_update(self):
        s = Server(validate_update=lambda update, context: 1, merge_updates=lambda updates: b"merged")
        a, wa, _ = await connect(s, room="n")
        await send(a, {"type": "doc-update", "room": "n", "doc": "d", "update": "AAED"})
        assert wa.next()["code"] == "invalid-message"
        s._docs.append("n", "d", "AAEC")
        await send(a, {"type": "doc-sync", "room": "n", "doc": "d", "step": 1, "stateVector": ""})
        assert wa.next()["update"] == "AAEC"

    async def test_refuses_an_update_when_validate_update_raises(self):
        errors = []

        def validate_update(update, context):
            raise RuntimeError("bad")

        s = Server(validate_update=validate_update, on_error=errors.append)
        a, wa, _ = await connect(s, room="n")
        await send(a, {"type": "doc-update", "room": "n", "doc": "d", "update": "AAED"})
        assert wa.next()["code"] == "invalid-message"
        assert len(errors) == 1

    async def test_sends_one_merged_step_2_with_merge_updates(self):
        s = Server(merge_updates=lambda updates: b"".join(updates))
        a, wa, _ = await connect(s, room="n")
        for update in ("AAEC", "AAED"):
            await send(a, {"type": "doc-update", "room": "n", "doc": "d", "update": update})
        await send(a, {"type": "doc-sync", "room": "n", "doc": "d", "step": 1, "stateVector": ""})
        merged = base64.b64encode(b"\x00\x01\x02\x00\x01\x03").decode()
        assert [frame["update"] for frame in wa.frames] == [merged]

    async def test_sends_the_stored_updates_one_by_one_when_merge_updates_raises(self):
        errors = []

        def merge_updates(updates):
            raise RuntimeError("bad update")

        s = Server(merge_updates=merge_updates, on_error=errors.append)
        a, wa, _ = await connect(s, room="n")
        for update in ("AAEC", "AAED"):
            await send(a, {"type": "doc-update", "room": "n", "doc": "d", "update": update})
        await send(a, {"type": "doc-sync", "room": "n", "doc": "d", "step": 1, "stateVector": ""})
        assert [frame["update"] for frame in wa.frames] == ["AAEC", "AAED"]
        assert len(errors) == 1


class TestAwareness:
    async def test_sets_state_user_id_to_the_user_of_the_session_by_default(self, server):
        a, _, _ = await connect(server, "u1", "n")
        _, wb, _ = await connect(server, "u2", "n")
        await send(a, {"type": "awareness", "room": "n", "state": {"user": {"id": "u9", "name": "Ana"}}})
        assert wb.next() == {
            "type": "awareness",
            "room": "n",
            "clientId": a.id,
            "state": {"user": {"id": "u1", "name": "Ana"}},
        }

    async def test_lets_authorize_awareness_change_or_refuse_a_state(self):
        def authorize_awareness(user, room, state):
            return False if state.get("bad") else {**state, "checked": True}

        s = Server(authorize_awareness=authorize_awareness)
        a, wa, _ = await connect(s, room="n")
        _, wb, _ = await connect(s, room="n")
        await send(a, {"type": "awareness", "room": "n", "state": {"x": 1}})
        assert wb.next()["state"] == {"x": 1, "checked": True}
        await send(a, {"type": "awareness", "room": "n", "state": {"bad": True}})
        assert wa.next()["code"] == "forbidden"
        assert wb.frames == []

    async def test_relays_the_state_and_removes_it_on_leave_on_close_and_after_the_timeout(self):
        now = [1000.0]
        s = Server(clock=lambda: now[0], awareness_timeout=30)
        a, wa, _ = await connect(s, room="n")
        b, wb, _ = await connect(s, room="n")
        c, _, _ = await connect(s, room="n")
        gone = {"type": "awareness", "room": "n", "state": None}
        await send(a, {"type": "awareness", "room": "n", "state": {"cursor": 1}})
        assert wb.next() == {"type": "awareness", "room": "n", "clientId": a.id, "state": {"cursor": 1}}
        await send(a, {"type": "leave", "id": "l", "room": "n"})
        assert wb.next() == {**gone, "clientId": a.id}
        # A member that sent no state leaves with no message.
        await c.closed()
        assert wb.frames == []
        await send(b, {"type": "awareness", "room": "n", "state": {"cursor": 2}})
        await send(a, {"type": "join", "id": "j2", "room": "n"})
        wa.frames.clear()
        now[0] += 31
        await s.sweep_awareness()
        assert wa.next() == {**gone, "clientId": b.id}
        assert s.awareness_rooms == 0
        await send(b, {"type": "awareness", "room": "n", "state": {"cursor": 3}})
        wa.frames.clear()
        await b.closed()
        assert wa.next() == {**gone, "clientId": b.id}

    async def test_refuses_awareness_in_a_room_that_is_not_joined(self, server):
        a, wa, _ = await connect(server)
        await send(a, {"type": "awareness", "room": "n", "state": {"x": 1}})
        assert wa.next()["code"] == "not-joined"


class TestAuthorizeAnswers:
    @pytest.mark.parametrize("answer", [None, "yes", 1, {}])
    async def test_allows_only_true(self, answer):
        s = Server(authorize=lambda user, room, action: answer)
        session, wire, _ = await connect(s)
        await send(session, {"type": "join", "id": "j", "room": "n"})
        assert wire.next()["code"] == "forbidden"

    def test_warns_at_the_start_when_authenticate_has_no_authorize(self):
        seen = []
        Server(authenticate=lambda token: None, on_warning=seen.append)
        assert "no authorize hook" in seen[0]
        with pytest.warns(UserWarning, match="no authorize hook"):
            Server(authenticate=lambda token: None)
        Server(authenticate=lambda token: None, authorize=lambda *args: True, on_warning=seen.append)
        assert len(seen) == 1


class TestTheEndOfASession:
    async def test_calls_on_session_end_once_with_the_session_its_user_and_its_rooms(self):
        ended = []
        s = Server(
            authenticate=lambda token: {"id": token},
            authorize=lambda *args: True,
            on_session_end=ended.append,
        )
        session, _, _ = await connect(s, "u1", "n")
        assert s.connections == 1
        await session.closed()
        await session.closed()
        assert ended == [{"id": session.id, "user": {"id": "u1"}, "rooms": ["n"]}]
        assert session.rooms == set()
        assert s.connections == 0

    async def test_gives_an_exception_of_on_session_end_to_on_error(self):
        errors = []

        def on_session_end(info):
            raise RuntimeError("bad")

        s = Server(on_session_end=on_session_end, on_error=errors.append)
        session, _, _ = await connect(s)
        await session.closed()
        assert len(errors) == 1

    async def test_leaves_each_room_when_the_leave_of_one_room_raises(self):
        class BrokenFanout(LocalFanout):
            async def leave(self, session, room):
                if room == "a":
                    raise RuntimeError("the broker is down")
                await super().leave(session, room)

        errors, ended, fanout = [], [], BrokenFanout()
        s = Server(fanout=fanout, on_error=errors.append, on_session_end=ended.append)
        session, _, _ = await connect(s, room="a")
        await send(session, {"type": "join", "id": "j2", "room": "b"})
        await session.closed()
        assert [str(error) for error in errors] == ["the broker is down"]
        assert ended[0]["rooms"] == ["a", "b"]
        assert len(fanout) == 1

    async def test_does_not_run_a_frame_after_the_close(self, server):
        session, wire, _ = await connect(server)
        await session.closed()
        await send(session, {"type": "ping", "id": "p"})
        assert wire.frames == []


ACTOR = {"type": "user", "id": "u2"}
TARGET = {"type": "note", "id": "1"}


class TestNotifications:
    async def test_notifies_a_user_on_the_per_user_room(self, server):
        _, wire, _ = await connect(server, "u1", "user:u1")
        made = await server.notify("u1", verb="commented", actor=ACTOR, target=TARGET, id="n1")
        feed = wire.next()
        assert feed["room"] == "user:u1"
        assert feed["ops"] == [{"op": "upsert", "document": {"data": made}}]
        assert made["attributes"]["verb"] == "commented"
        assert made["attributes"]["createdAt"].endswith("Z")
        assert server.notifications.unread_count("u1") == 1

    async def test_marks_read_through_a_write_and_feeds_the_other_tabs(self, server):
        a, wa, _ = await connect(server, "u1", "user:u1")
        _, wb, _ = await connect(server, "u1", "user:u1")
        await server.notify("u1", verb="commented", actor=ACTOR, target=TARGET, id="n1")
        wa.frames.clear()
        wb.frames.clear()
        data = {"type": "notification", "id": "n1", "attributes": {"readAt": "2026-12-03T10:00:00.000Z"}}
        op = {"op": "upsert", "document": {"data": data}}
        await send(a, {"type": "write", "id": "w1", "room": "user:u1", "op": op})
        ack = wa.next()
        assert ack["document"]["data"]["attributes"]["readAt"] == "2026-12-03T10:00:00.000Z"
        assert wb.next()["ops"][0]["document"] == ack["document"]
        assert server.notifications.unread_count("u1") == 0

    async def test_sets_a_time_only_when_it_has_no_value(self, server):
        a, wa, _ = await connect(server, "u1", "user:u1")
        await server.notify("u1", verb="commented", actor=ACTOR, target=TARGET, id="n1")
        await server.archive("u1", "n1")
        archived = server.notifications.get("u1", "n1")["attributes"]["archivedAt"]
        wa.frames.clear()
        data = {
            "type": "notification",
            "id": "n1",
            "attributes": {"readAt": "2026-12-03T10:00:00.000Z", "archivedAt": None},
        }
        await send(
            a,
            {
                "type": "write",
                "id": "w",
                "room": "user:u1",
                "op": {"op": "upsert", "document": {"data": data}},
            },
        )
        attributes = wa.next()["document"]["data"]["attributes"]
        assert attributes["archivedAt"] == archived
        assert attributes["readAt"] == "2026-12-03T10:00:00.000Z"
        again = {**data, "attributes": {"readAt": "2027-01-01T00:00:00.000Z"}}
        await send(
            a,
            {
                "type": "write",
                "id": "w2",
                "room": "user:u1",
                "op": {"op": "upsert", "document": {"data": again}},
            },
        )
        assert wa.next()["document"]["data"]["attributes"]["readAt"] == "2026-12-03T10:00:00.000Z"

    async def test_rejects_other_writes_to_a_per_user_room(self, server):
        a, wa, _ = await connect(server, "u1", "user:u1")
        await send(a, {"type": "write", "id": "w1", "room": "user:u1", "op": note("x")})
        assert wa.next()["status"] == 422
        missing = {"type": "notification", "id": "none", "attributes": {"readAt": "2026-12-03T10:00:00.000Z"}}
        op = {"op": "upsert", "document": {"data": missing}}
        await send(a, {"type": "write", "id": "w2", "room": "user:u1", "op": op})
        assert wa.next()["status"] == 404
        ref = {"op": "delete", "ref": {"type": "notification", "id": "n1"}}
        await send(a, {"type": "write", "id": "w3", "room": "user:u1", "op": ref})
        assert wa.next()["status"] == 422

    async def test_marks_all_as_read_and_archives_and_feeds_the_changes(self, server):
        _, wire, _ = await connect(server, "u1", "user:u1")
        for index in range(3):
            await server.notify("u1", verb="commented", actor=ACTOR, target=TARGET, id=f"n{index}")
        wire.frames.clear()
        assert await server.mark_all_read("u1") == 3
        assert len(wire.next()["ops"]) == 3
        assert await server.mark_all_read("u1") == 0
        assert (await server.mark_read("u1", "none")) is None
        await server.archive("u1", "n0")
        assert wire.next()["ops"][0]["document"]["data"]["attributes"]["archivedAt"] is not None
        assert [n["id"] for n in server.notifications.list("u1", filter="archived")["data"]] == ["n0"]


class TestTheNotificationStore:
    def make(self, count):
        store = MemoryNotificationStore()
        for index in range(count):
            store.add(
                "u1",
                {
                    "type": "notification",
                    "id": f"n{index}",
                    "attributes": {"readAt": None, "archivedAt": None},
                },
            )
        return store

    def test_lists_the_newest_first_in_pages(self):
        store = self.make(5)
        page = store.list("u1", limit=2)
        assert ([n["id"] for n in page["data"]], page["next"]) == (["n4", "n3"], "n3")
        page = store.list("u1", limit=2, before="n3")
        assert ([n["id"] for n in page["data"]], page["next"]) == (["n2", "n1"], "n1")
        page = store.list("u1", limit=2, before="n1")
        assert ([n["id"] for n in page["data"]], page["next"]) == (["n0"], None)
        assert store.list("u1", before="none")["data"] == []
        assert len(store.list("u1", limit=0)["data"]) == 1

    def test_gives_the_page_after_a_notification_that_left_the_filter(self):
        store = self.make(4)
        store.mark_all_read("u2", "2026-12-03T10:00:00Z")
        store.update("u1", "n2", {"readAt": "2026-12-03T10:00:00Z"})
        page = store.list("u1", filter="unread", before="n2", limit=1)
        assert ([n["id"] for n in page["data"]], page["next"]) == (["n1"], "n1")

    def test_filters_counts_the_unread_and_gives_copies(self):
        store = self.make(3)
        store.update("u1", "n0", {"readAt": "2026-12-03T10:00:00Z", "verb": "changed"})
        store.update("u1", "n1", {"archivedAt": "2026-12-03T10:00:00Z"})
        assert [n["id"] for n in store.list("u1", filter="unread")["data"]] == ["n2"]
        assert [n["id"] for n in store.list("u1", filter="all")["data"]] == ["n2", "n0"]
        assert [n["id"] for n in store.list("u1", filter="archived")["data"]] == ["n1"]
        assert store.unread_count("u1") == 1
        assert "verb" not in store.get("u1", "n0")["attributes"]
        store.get("u1", "n2")["attributes"]["readAt"] = "changed"
        assert store.get("u1", "n2")["attributes"]["readAt"] is None
        assert store.update("u1", "none", {}) is None
