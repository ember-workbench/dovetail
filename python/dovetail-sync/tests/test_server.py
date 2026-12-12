"""The port of ruby/dovetail/spec/dovetail/server_spec.rb."""

from __future__ import annotations

import asyncio
import json
from typing import Any

import pytest

from dovetail_sync.server import LocalFanout, Server, Session
from dovetail_sync.stores import MemoryDocPersistence, MemoryFeedLog, MemoryNotificationStore

from .support import Wire, send, settle

HELLO = {"type": "hello", "versions": [1]}
PAYLOAD: dict[str, Any] = {
    "verb": "commented",
    "actor": {"type": "user", "id": "u1"},
    "target": {"type": "note", "id": "7"},
}


def note(title: str) -> dict[str, Any]:
    return {"op": "upsert", "document": {"data": {"type": "note", "id": "1", "attributes": {"title": title}}}}


@pytest.fixture
def server() -> Server:
    # The time 0, so the cursors of a new room start at c1.
    return Server(
        authenticate=lambda token: None if token == "bad" else {"id": token or "anonymous"},
        feed_log=MemoryFeedLog(clock=lambda: 0),
        on_warning=lambda _message: None,
    )


async def client(
    server: Server, token: str | None = None, room: str | None = None
) -> tuple[Session, Wire, dict[str, Any]]:
    wire = Wire()
    session = server.connect(wire)
    await send(session, {**HELLO, "token": token or "guest"})
    welcome = wire.next()
    if room is not None:
        await send(session, {"type": "join", "id": "j", "room": room})
        wire.next()
    return session, wire, welcome


async def joined(server: Server, room: str = "n") -> tuple[Session, Wire]:
    """A session with a hello and a join, and no frames on its wire."""
    wire = Wire()
    session = server.connect(wire)
    await send(session, HELLO)
    await send(session, {"type": "join", "id": "j", "room": room})
    wire.frames.clear()
    return session, wire


# hello


async def test_answers_with_welcome_the_version_a_session_and_the_user(server: Server) -> None:
    _, _, welcome = await client(server, "u1")
    assert welcome["type"] == "welcome"
    assert welcome["version"] == 1
    assert welcome["user"] == {"id": "u1"}
    assert welcome["session"].startswith("s-")


async def test_refuses_a_bad_token_does_not_show_it_and_closes(server: Server) -> None:
    _, wire, error = await client(server, "bad")
    assert error["type"] == "error"
    assert error["code"] == "unauthorized"
    assert "bad" not in json.dumps(error)
    assert wire.closed is not None
    assert wire.closed[0] == 1008


async def test_refuses_a_missing_or_blank_token_before_it_calls_authenticate() -> None:
    calls: list[Any] = []

    def authenticate(token: Any) -> dict[str, str]:
        calls.append(token)
        return {"id": "u1"}

    s = Server(authenticate=authenticate, on_warning=lambda _m: None)
    for token in (None, "", "   "):
        wire = Wire()
        hello: dict[str, Any] = dict(HELLO)
        if token is not None:
            hello["token"] = token
        await send(s.connect(wire), hello)
        assert wire.next()["code"] == "unauthorized"
        assert wire.closed is not None
        assert wire.closed[0] == 1008
    assert await s.authenticate(None) is None
    assert await s.authenticate(" ") is None
    assert calls == []


async def test_gives_a_missing_token_to_authenticate_with_allow_anonymous() -> None:
    s = Server(
        authenticate=lambda token: {"id": token or "anonymous"},
        allow_anonymous=True,
        on_warning=lambda _m: None,
    )
    wire = Wire()
    await send(s.connect(wire), HELLO)
    frame = wire.next()
    assert (frame["type"], frame["user"]) == ("welcome", {"id": "anonymous"})


async def test_answers_a_frame_with_bytes_that_are_not_utf8_with_an_error_and_does_not_raise(
    server: Server,
) -> None:
    _, wire, _ = await client(server, "u1")
    session = server.connect(wire)
    await session.receive(b'{"type":"hello","versions":[1],"token":"\xff"}')
    await session.receive('{"type":"hello","versions":[1],"token":"\udcff"}')
    await settle()
    for frame in wire.frames[-2:]:
        assert (frame["type"], frame["code"]) == ("error", "invalid-message")


async def test_refuses_a_hello_with_no_common_version(server: Server) -> None:
    wire = Wire()
    await send(server.connect(wire), {"type": "hello", "versions": [99]})
    assert wire.next()["code"] == "unsupported-version"
    assert wire.closed == (1002, "unsupported version")


async def test_needs_hello_first_and_answers_a_frame_that_is_not_valid(server: Server) -> None:
    wire = Wire()
    session = server.connect(wire)
    await send(session, {"type": "ping", "id": "p1"})
    frame = wire.next()
    assert (frame["ref"], frame["code"]) == ("p1", "invalid-message")
    await session.receive("{nope")
    await settle()
    assert wire.next()["code"] == "invalid-message"
    await send(session, {**HELLO, "token": "u1"})
    await send(session, {**HELLO, "token": "u1"})
    assert wire.frames[-1]["message"] == "Send hello once."


# rooms and the store feed


async def test_acks_a_write_with_the_cursor_and_feeds_the_other_members_only(server: Server) -> None:
    a, wa, _ = await client(server, None, "note:1")
    _, wb, _ = await client(server, None, "note:1")
    await send(a, {"type": "write", "id": "w1", "room": "note:1", "op": note("Plan")})
    assert wa.next() == {"type": "ack", "ref": "w1", "cursor": "c1"}
    assert wb.next() == {"type": "feed", "room": "note:1", "cursor": "c1", "ops": [note("Plan")]}
    assert wa.frames == []


async def test_refuses_a_write_to_a_room_that_is_not_joined_and_a_forbidden_join() -> None:
    s = Server(authorize=lambda _user, room, _action: room != "secret")
    wire = Wire()
    session = s.connect(wire)
    await send(session, HELLO)
    wire.next()
    await send(session, {"type": "write", "id": "w1", "room": "x", "op": note("a")})
    frame = wire.next()
    assert (frame["ref"], frame["code"]) == ("w1", "not-joined")
    await send(session, {"type": "join", "id": "j1", "room": "secret"})
    frame = wire.next()
    assert (frame["ref"], frame["code"]) == ("j1", "forbidden")


async def test_lets_a_user_join_only_the_own_per_user_room(server: Server) -> None:
    a, wa, _ = await client(server, "u1")
    await send(a, {"type": "join", "id": "j1", "room": "user:u2"})
    assert wa.next()["code"] == "forbidden"
    await send(a, {"type": "join", "id": "j2", "room": "user:u1"})
    assert wa.next()["type"] == "ack"


async def test_sends_the_reject_of_handle_write_and_acks_with_its_document() -> None:
    document = {"data": {"type": "note", "id": "1", "attributes": {"title": "S"}}}

    def handle_write(write: dict[str, Any]) -> dict[str, Any]:
        if write["op"]["document"]["data"]["attributes"]["title"] == "":
            return {"ok": False, "status": 422, "errors": [{"title": "Invalid"}]}
        return {"ok": True, "document": document}

    s = Server(feed_log=MemoryFeedLog(clock=lambda: 0), handle_write=handle_write)
    session, wire = await joined(s)
    await send(session, {"type": "write", "id": "w1", "room": "n", "op": note("")})
    assert wire.next() == {"type": "reject", "ref": "w1", "status": 422, "errors": [{"title": "Invalid"}]}
    await send(session, {"type": "write", "id": "w2", "room": "n", "op": note("x")})
    assert wire.next() == {"type": "ack", "ref": "w2", "cursor": "c1", "document": document}


async def test_answers_an_exception_of_a_hook_with_a_safe_internal_error() -> None:
    errors: list[BaseException] = []

    def handle_write(_write: dict[str, Any]) -> dict[str, Any]:
        raise RuntimeError("db password hunter2")

    s = Server(handle_write=handle_write, on_error=errors.append)
    session, wire = await joined(s)
    await send(session, {"type": "write", "id": "w1", "room": "n", "op": note("x")})
    error = wire.next()
    assert (error["ref"], error["code"]) == ("w1", "internal")
    assert "hunter2" not in json.dumps(error)
    assert len(errors) == 1


async def test_publishes_host_changes_and_replays_the_feed_after_since(server: Server) -> None:
    a, wa, _ = await client(server, None, "note:1")
    assert await server.publish("note:1", note("One")["document"]) == "c1"
    assert await server.remove("note:1", {"type": "note", "id": "2"}) == "c2"
    await settle()
    assert wa.next()["cursor"] == "c1"
    assert wa.next()["cursor"] == "c2"
    await send(a, {"type": "join", "id": "j2", "room": "note:1", "since": "c1"})
    assert wa.next() == {"type": "ack", "ref": "j2", "cursor": "c2"}
    feed = wa.next()
    assert (feed["type"], feed["cursor"]) == ("feed", "c2")
    assert feed["ops"] == [{"op": "delete", "ref": {"type": "note", "id": "2"}}]


async def test_refuses_a_notification_outside_the_per_user_room_in_a_write_and_in_publish(
    server: Server,
) -> None:
    fake = {
        "type": "notification",
        "id": "n1",
        "attributes": {"verb": "x", "createdAt": "2026-12-03T10:00:00.000Z", "readAt": None, "seenAt": None},
        "relationships": {
            "actor": {"data": {"type": "user", "id": "u9"}},
            "target": {"data": {"type": "note", "id": "1"}},
        },
    }
    a, wa, _ = await client(server, None, "note:1")
    await send(
        a, {"type": "write", "id": "w1", "room": "note:1", "op": {"op": "upsert", "document": {"data": fake}}}
    )
    frame = wa.next()
    assert (frame["type"], frame["ref"], frame["status"]) == ("reject", "w1", 403)
    included = {"data": note("x")["document"]["data"], "included": [fake]}
    await send(
        a, {"type": "write", "id": "w2", "room": "note:1", "op": {"op": "upsert", "document": included}}
    )
    frame = wa.next()
    assert (frame["type"], frame["ref"], frame["status"]) == ("reject", "w2", 403)
    with pytest.raises(ValueError, match="per-user room"):
        await server.publish("note:1", {"data": fake})


async def test_gives_the_write_id_to_handle_write_so_a_host_can_find_a_resend() -> None:
    writes: list[dict[str, Any]] = []

    def handle_write(write: dict[str, Any]) -> dict[str, Any]:
        writes.append(write)
        return {"ok": True}

    s = Server(handle_write=handle_write)
    session, _ = await joined(s)
    await send(session, {"type": "write", "id": "w1", "room": "n", "op": note("x")})
    assert (writes[0]["id"], writes[0]["room"]) == ("w1", "n")
    assert set(writes[0]) == {"user", "session", "id", "room", "op"}
    assert writes[0]["session"] == session.id


async def test_refuses_to_publish_a_document_that_is_not_valid(server: Server) -> None:
    with pytest.raises(ValueError, match=r"data\.id"):
        await server.publish("n", {"data": {"type": "note"}})


async def test_limits_the_rooms_of_one_connection() -> None:
    s = Server(limits={"max_rooms": 1})
    wire = Wire()
    session = s.connect(wire)
    await send(session, HELLO)
    await send(session, {"type": "join", "id": "j1", "room": "a"})
    await send(session, {"type": "join", "id": "j2", "room": "b"})
    frame = wire.frames[-1]
    assert (frame["ref"], frame["code"]) == ("j2", "rate-limited")


# cursors and reset (R11)


async def test_answers_a_join_with_reset_and_sends_no_feed_when_it_cannot_replay_after_since() -> None:
    s = Server(feed_log=MemoryFeedLog(history=2, clock=lambda: 0))
    wire = Wire()
    a = s.connect(wire)
    await send(a, HELLO)
    wire.frames.clear()
    await send(a, {"type": "join", "id": "j1", "room": "n", "since": "c5"})
    assert wire.next() == {"type": "ack", "ref": "j1", "cursor": "c0", "reset": True}
    for i in range(3):
        await s.publish("n", note(f"v{i}")["document"])
    await settle()
    wire.frames.clear()
    await send(a, {"type": "join", "id": "j2", "room": "n", "since": "c0"})
    assert wire.next() == {"type": "ack", "ref": "j2", "cursor": "c3", "reset": True}
    await send(a, {"type": "join", "id": "j3", "room": "n", "since": "c1"})
    assert wire.next() == {"type": "ack", "ref": "j3", "cursor": "c3"}
    feed = wire.next()
    assert (feed["type"], feed["cursor"]) == ("feed", "c3")
    await send(a, {"type": "join", "id": "j4", "room": "n", "since": "x7"})
    frame = wire.next()
    assert (frame["ref"], frame["reset"]) == ("j4", True)
    assert wire.frames == []


async def test_replays_the_feed_in_chunks_of_max_ops() -> None:
    s = Server(feed_log=MemoryFeedLog(clock=lambda: 0), limits={"max_ops": 2})
    for i in range(5):
        await s.publish("n", note(f"v{i}")["document"])
    wire = Wire()
    session = s.connect(wire)
    await send(session, HELLO)
    wire.frames.clear()
    await send(session, {"type": "join", "id": "j", "room": "n", "since": "c0"})
    assert wire.next()["cursor"] == "c5"
    assert [(f["cursor"], len(f["ops"])) for f in wire.frames] == [("c2", 2), ("c4", 2), ("c5", 1)]


# memory limits (S5)


async def test_refuses_a_doc_update_over_max_doc_bytes_with_too_large() -> None:
    s = Server(docs=MemoryDocPersistence(max_doc_bytes=6))
    session, wire = await joined(s)
    await send(session, {"type": "doc-update", "room": "n", "doc": "d", "update": "AAEC"})
    await send(session, {"type": "doc-update", "room": "n", "doc": "d", "update": "AAED"})
    frame = wire.frames[-1]
    assert (frame["type"], frame["code"]) == ("error", "too-large")


async def test_does_not_keep_rooms_or_users_that_it_only_read() -> None:
    fanout = LocalFanout()
    s = Server(fanout=fanout)
    session = s.connect(Wire())
    await send(session, HELLO)
    await send(session, {"type": "join", "id": "j", "room": "n"})
    await send(session, {"type": "awareness", "room": "n", "state": None})
    await send(session, {"type": "leave", "id": "l", "room": "n"})
    await fanout.deliver("other", {"type": "pong", "ref": "p"})
    assert fanout.size() == 0
    assert s.awareness_rooms() == 0
    store = MemoryNotificationStore()
    await store.list("nobody")
    await store.unread_count("nobody")
    await store.mark_all_read("nobody", "2026-12-03T10:00:00Z")
    assert await store.users() == 0


# docs


async def test_relays_updates_with_the_origin_and_answers_step_1_with_the_stored_updates(
    server: Server,
) -> None:
    a, wa, _ = await client(server, None, "n")
    b, wb, _ = await client(server, None, "n")
    await send(b, {"type": "doc-sync", "room": "n", "doc": "body", "step": 1, "stateVector": ""})
    assert wb.next() == {"type": "doc-sync", "room": "n", "doc": "body", "step": 2, "update": ""}
    await send(a, {"type": "doc-update", "room": "n", "doc": "body", "update": "AAEC"})
    await send(a, {"type": "doc-sync", "room": "n", "doc": "body", "step": 2, "update": "AAED"})
    assert wb.next() == {"type": "doc-update", "room": "n", "doc": "body", "update": "AAEC", "origin": a.id}
    assert wb.next()["update"] == "AAED"
    await send(b, {"type": "doc-sync", "room": "n", "doc": "body", "step": 1, "stateVector": ""})
    assert [wb.next()["update"], wb.next()["update"]] == ["AAEC", "AAED"]
    assert wa.frames == []


async def test_refuses_a_doc_update_and_a_step_2_that_authorize_does_not_allow_as_a_write() -> None:
    calls: list[tuple[str, str]] = []

    def authorize(_user: Any, room: str, action: str) -> bool:
        calls.append((room, action))
        return action != "write"

    s = Server(authorize=authorize)
    a, wire_a = await joined(s)
    b, wire_b = await joined(s)
    await send(a, {"type": "doc-update", "room": "n", "doc": "body", "update": "AAEC"})
    frame = wire_a.next()
    assert (frame["type"], frame["code"]) == ("error", "forbidden")
    await send(a, {"type": "doc-sync", "room": "n", "doc": "body", "step": 2, "update": "AAED"})
    frame = wire_a.next()
    assert (frame["type"], frame["code"]) == ("error", "forbidden")
    assert ("n", "write") in calls
    assert wire_b.frames == []
    await send(b, {"type": "doc-sync", "room": "n", "doc": "body", "step": 1, "stateVector": ""})
    frame = wire_b.next()
    assert (frame["step"], frame["update"]) == (2, "")


async def test_refuses_an_update_that_validate_update_refuses_and_does_not_store_or_relay_it() -> None:
    calls: list[tuple[bytes, dict[str, Any]]] = []

    def validate_update(data: bytes, context: dict[str, Any]) -> bool:
        calls.append((data, context))
        return data != b"\x00\x01\x02"

    s = Server(validate_update=validate_update)
    a, wire_a = await joined(s)
    b, wire_b = await joined(s)
    await send(a, {"type": "doc-update", "room": "n", "doc": "body", "update": "AAEC"})
    frame = wire_a.next()
    assert (frame["type"], frame["code"]) == ("error", "invalid-message")
    context = calls[0][1]
    assert (context["room"], context["doc"], context["session"]) == ("n", "body", a.id)
    assert wire_b.frames == []
    await send(b, {"type": "doc-sync", "room": "n", "doc": "body", "step": 1, "stateVector": ""})
    assert wire_b.next()["update"] == ""


async def test_sends_the_stored_updates_one_by_one_when_merge_updates_raises() -> None:
    errors: list[BaseException] = []

    def merge_updates(_updates: list[bytes]) -> bytes:
        raise RuntimeError("bad update")

    s = Server(merge_updates=merge_updates, on_error=errors.append)
    session, wire = await joined(s)
    await send(session, {"type": "doc-update", "room": "n", "doc": "d", "update": "AAEC"})
    await send(session, {"type": "doc-update", "room": "n", "doc": "d", "update": "AAED"})
    wire.frames.clear()
    await send(session, {"type": "doc-sync", "room": "n", "doc": "d", "step": 1, "stateVector": ""})
    assert [f["update"] for f in wire.frames] == ["AAEC", "AAED"]
    assert [str(e) for e in errors] == ["bad update"]


async def test_sends_one_merged_step_2_with_merge_updates() -> None:
    s = Server(merge_updates=lambda updates: bytes([len(updates)]))
    session, wire = await joined(s)
    await send(session, {"type": "doc-update", "room": "n", "doc": "d", "update": "AAEC"})
    await send(session, {"type": "doc-update", "room": "n", "doc": "d", "update": "AAED"})
    await send(session, {"type": "doc-sync", "room": "n", "doc": "d", "step": 1, "stateVector": ""})
    frame = wire.frames[-1]
    assert (frame["step"], frame["update"]) == (2, "Ag==")


# awareness identity (S9)


async def test_sets_state_user_id_to_the_user_of_the_session_by_default(server: Server) -> None:
    a, _, _ = await client(server, "u1", "n")
    _, wb, _ = await client(server, "u2", "n")
    await send(a, {"type": "awareness", "room": "n", "state": {"user": {"id": "u2", "name": "Fake"}}})
    assert wb.next()["state"] == {"user": {"id": "u1", "name": "Fake"}}


async def test_lets_authorize_awareness_change_or_refuse_a_state() -> None:
    def authorize_awareness(_user: Any, _room: str, state: dict[str, Any]) -> Any:
        return False if state.get("typing") == "no" else {**state, "checked": True}

    s = Server(authorize_awareness=authorize_awareness)
    a, wire_a = await joined(s)
    _, wire_b = await joined(s)
    await send(a, {"type": "awareness", "room": "n", "state": {"typing": "no"}})
    assert wire_a.next()["code"] == "forbidden"
    await send(a, {"type": "awareness", "room": "n", "state": {"typing": True}})
    assert wire_b.next()["state"] == {"typing": True, "checked": True}


# authorize answers (S13)


async def test_allows_only_true_a_hook_that_gives_none_or_a_string_refuses() -> None:
    for answer in (None, "yes", 1):
        s = Server(authorize=lambda *_args, answer=answer: answer)
        wire = Wire()
        session = s.connect(wire)
        await send(session, HELLO)
        await send(session, {"type": "join", "id": "j", "room": "n"})
        assert wire.frames[-1]["code"] == "forbidden"


async def test_warns_at_the_start_when_authenticate_has_no_authorize() -> None:
    warnings: list[str] = []
    Server(authenticate=lambda _t: None, on_warning=warnings.append)
    Server(authenticate=lambda _t: None, authorize=lambda *_a: True, on_warning=warnings.append)
    assert len(warnings) == 1
    assert "authorize" in warnings[0]


# awareness


async def test_relays_the_state_and_removes_it_on_leave_on_close_and_after_the_timeout() -> None:
    now = [0.0]
    s = Server(awareness_timeout=10, clock=lambda: now[0])
    (a, w0), (b, w1), (c, w2) = [await joined(s) for _ in range(3)]
    await send(a, {"type": "awareness", "room": "n", "state": {"typing": True}})
    assert w1.next() == {"type": "awareness", "room": "n", "clientId": a.id, "state": {"typing": True}}
    w2.frames.clear()
    await send(a, {"type": "leave", "id": "l1", "room": "n"})
    frame = w1.next()
    assert (frame["clientId"], frame["state"]) == (a.id, None)
    await send(b, {"type": "awareness", "room": "n", "state": {}})
    w2.frames.clear()
    await b.closed()
    await settle()
    frame = w2.next()
    assert (frame["clientId"], frame["state"]) == (b.id, None)
    await send(c, {"type": "awareness", "room": "n", "state": {}})
    _, watcher = await joined(s)
    now[0] = 5
    await s.sweep_awareness()
    await settle()
    assert watcher.frames == []
    now[0] = 11
    await s.sweep_awareness()
    await settle()
    frame = watcher.next()
    assert (frame["clientId"], frame["state"]) == (c.id, None)
    assert w0.frames == [{"type": "ack", "ref": "l1"}]


# the end of a session


async def test_calls_on_session_end_once_with_the_session_its_user_and_its_rooms_when_the_wire_closes() -> (
    None
):
    ended: list[dict[str, Any]] = []
    s = Server(
        authenticate=lambda token: {"id": token}, on_session_end=ended.append, on_warning=lambda _m: None
    )
    session = s.connect(Wire())
    await send(session, {**HELLO, "token": "ana"})
    await send(session, {"type": "join", "id": "j1", "room": "n1"})
    await send(session, {"type": "join", "id": "j2", "room": "n2"})
    await session.closed()
    await session.closed()
    assert ended == [{"id": session.id, "user": {"id": "ana"}, "rooms": ["n1", "n2"]}]
    assert session.is_open is False


async def test_does_not_keep_a_session_in_a_room_when_the_wire_closes_during_a_join() -> None:
    gate = asyncio.Event()

    async def authorize(_user: Any, room: str, _action: str) -> bool:
        if room == "slow":
            await gate.wait()
        return True

    s = Server(authorize=authorize)
    session = s.connect(Wire())
    await send(session, HELLO)
    joining = asyncio.create_task(session.receive(json.dumps({"type": "join", "id": "j", "room": "slow"})))
    await settle()
    closing = asyncio.create_task(session.closed())
    await asyncio.sleep(0.05)
    gate.set()
    await asyncio.gather(joining, closing)
    assert session.rooms == set()


async def test_gives_an_exception_of_on_session_end_to_on_error() -> None:
    errors: list[BaseException] = []

    def on_session_end(_info: dict[str, Any]) -> None:
        raise RuntimeError("boom")

    s = Server(on_session_end=on_session_end, on_error=errors.append)
    await s.connect(Wire()).closed()
    assert [str(e) for e in errors] == ["boom"]


# notifications


async def test_notifies_a_user_on_the_per_user_room(server: Server) -> None:
    _, w2, _ = await client(server, "u2", "user:u2")
    _, w3, _ = await client(server, "u3", "user:u3")
    n = await server.notify("u2", **PAYLOAD)
    assert n["attributes"]["verb"] == "commented"
    assert n["attributes"]["readAt"] is None
    await settle()
    frame = w2.next()
    assert frame["room"] == "user:u2"
    assert frame["ops"] == [{"op": "upsert", "document": {"data": n}}]
    assert w3.frames == []


async def test_marks_read_through_a_write_and_feeds_the_other_tabs(server: Server) -> None:
    tab1, w1, _ = await client(server, "u2", "user:u2")
    _, w2, _ = await client(server, "u2", "user:u2")
    n = await server.notify("u2", **PAYLOAD, id="n1")
    await settle()
    w1.frames.clear()
    w2.frames.clear()
    changed = {**n, "attributes": {**n["attributes"], "verb": "hacked", "readAt": "2026-12-03T10:00:00.000Z"}}
    await send(
        tab1,
        {
            "type": "write",
            "id": "w1",
            "room": "user:u2",
            "op": {"op": "upsert", "document": {"data": changed}},
        },
    )
    ack = w1.next()
    attributes = ack["document"]["data"]["attributes"]
    assert (attributes["verb"], attributes["readAt"]) == ("commented", "2026-12-03T10:00:00.000Z")
    assert w2.next()["ops"][0]["document"]["data"]["id"] == "n1"
    assert (await server.notifications.list("u2", filter="unread"))["data"] == []
    nope = {
        "type": "write",
        "id": "w2",
        "room": "user:u2",
        "op": {"op": "upsert", "document": {"data": {**changed, "id": "nope"}}},
    }
    await send(tab1, nope)
    frame = w1.next()
    assert (frame["type"], frame["status"]) == ("reject", 404)


async def test_sets_a_time_only_when_it_has_no_value_so_an_old_queued_write_does_not_undo_a_change(
    server: Server,
) -> None:
    tab, wire, _ = await client(server, "u2", "user:u2")
    n = await server.notify("u2", **PAYLOAD, id="n1")
    await settle()
    wire.frames.clear()

    async def write(id: str, attributes: dict[str, Any]) -> dict[str, Any]:
        data = {**n, "attributes": {**n["attributes"], **attributes}}
        await send(
            tab,
            {
                "type": "write",
                "id": id,
                "room": "user:u2",
                "op": {"op": "upsert", "document": {"data": data}},
            },
        )
        result: dict[str, Any] = wire.next()["document"]["data"]["attributes"]
        return result

    archived = "2026-12-03T10:00:00.000Z"
    assert (await write("w1", {"archivedAt": archived}))["archivedAt"] == archived
    read = "2026-12-03T11:00:00.000Z"
    attributes = await write("w2", {"readAt": read, "archivedAt": None})
    assert (attributes["readAt"], attributes["archivedAt"]) == (read, archived)
    assert (await write("w3", {"readAt": "2026-12-03T12:00:00.000Z"}))["readAt"] == read


async def test_marks_all_as_read_and_archives_and_feeds_the_changes(server: Server) -> None:
    _, wire, _ = await client(server, "u2", "user:u2")
    one = await server.notify("u2", **PAYLOAD)
    await server.notify("u2", **PAYLOAD)
    await settle()
    wire.frames.clear()
    assert await server.mark_all_read("u2") == 2
    await settle()
    assert len(wire.next()["ops"]) == 2
    await server.archive("u2", one["id"])
    await settle()
    assert isinstance(wire.next()["ops"][0]["document"]["data"]["attributes"]["archivedAt"], str)
    assert len((await server.notifications.list("u2", filter="archived"))["data"]) == 1


async def test_marks_one_as_read_with_the_time_of_the_clock_and_gives_none_for_an_unknown_id() -> None:
    now = [0.1239]
    s = Server(clock=lambda: now[0], authenticate=lambda token: {"id": token}, on_warning=lambda _m: None)
    _, wire, _ = await client(s, "u2", "user:u2")
    n = await s.notify("u2", **PAYLOAD, attributes={"extra": 1})
    # The milliseconds are cut, not rounded, as `iso8601(3)` of Ruby does.
    assert n["attributes"]["createdAt"] == "1970-01-01T00:00:00.123Z"
    assert n["attributes"]["extra"] == 1
    now[0] = 1_796_293_800.5
    changed = await s.mark_read("u2", n["id"])
    assert changed is not None
    assert changed["attributes"]["readAt"] == "2026-12-03T10:30:00.500Z"
    assert await s.mark_read("u2", "nope") is None
    await settle()
    assert len(wire.frames) == 2
