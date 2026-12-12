"""The asyncio rules of the Python server: one outbox for each session, and plain or async hooks."""

from __future__ import annotations

import asyncio
import json
import re
from collections.abc import Awaitable, Callable
from typing import Any

import pytest

from dovetail_sync.server import DEFAULT_SERVER_LIMITS, Server, Session
from dovetail_sync.stores import MemoryFeedLog

from .support import Wire, send, settle

HELLO = {"type": "hello", "versions": [1]}


class SlowWire(Wire):
    """A wire that sends a frame only when its gate is open, and counts the sends at one time."""

    def __init__(self) -> None:
        super().__init__()
        self.gate = asyncio.Event()
        self.gate.set()
        self.sending = 0
        self.most = 0

    async def send_text(self, text: str) -> None:
        self.sending += 1
        self.most = max(self.most, self.sending)
        await asyncio.sleep(0)
        await self.gate.wait()
        self.sending -= 1
        await super().send_text(text)


async def joined(server: Server, wire: Wire | None = None, room: str = "n") -> tuple[Session, Wire]:
    wire = wire or Wire()
    session = server.connect(wire)
    await send(session, HELLO)
    await send(session, {"type": "join", "id": "j", "room": room})
    wire.frames.clear()
    wire.log.clear()
    return session, wire


def note(title: str) -> dict[str, Any]:
    return {"op": "upsert", "document": {"data": {"type": "note", "id": "1", "attributes": {"title": title}}}}


async def test_has_the_limits_of_the_protocol_and_of_the_server() -> None:
    limits = Server().limits
    assert limits == {
        "max_message_bytes": 1024 * 1024,
        "max_name_length": 256,
        "max_ops": 1000,
        "max_depth": 32,
        "max_rooms": 100,
        "max_buffered_bytes": 8 * 1024 * 1024,
    }
    assert dict(DEFAULT_SERVER_LIMITS) == limits
    assert Server(limits={"max_rooms": 2}).limits["max_rooms"] == 2


async def test_names_a_session_s_and_a_uuid() -> None:
    session = Server().connect(Wire())
    assert re.fullmatch(r"s-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", session.id)
    assert session.rooms == set()
    assert session.user is None
    assert session.version is None
    assert session.is_open is True


async def test_send_message_is_plain_and_one_writer_sends_the_frames_in_order() -> None:
    wire = SlowWire()
    session = Server().connect(wire)
    for i in range(50):
        assert session.send_message({"type": "pong", "ref": f"p{i}"}) is None
    await session.flush()
    assert [f["ref"] for f in wire.frames] == [f"p{i}" for i in range(50)]
    assert wire.most == 1


async def test_runs_the_frames_of_a_session_one_at_a_time_in_order() -> None:
    running = [0, 0]

    async def authorize(_user: Any, room: str, _action: str) -> bool:
        running[0] += 1
        running[1] = max(running[1], running[0])
        await asyncio.sleep(0.01 if room == "r0" else 0)
        running[0] -= 1
        return True

    s = Server(authorize=authorize)
    wire = Wire()
    session = s.connect(wire)
    await send(session, HELLO)
    wire.frames.clear()
    frames = [json.dumps({"type": "join", "id": f"j{i}", "room": f"r{i}"}) for i in range(5)]
    await asyncio.gather(*(session.receive(frame) for frame in frames))
    await settle()
    assert [f["ref"] for f in wire.frames] == [f"j{i}" for i in range(5)]
    assert running[1] == 1


async def test_queues_the_close_after_the_frames_before_it() -> None:
    s = Server(authenticate=lambda _token: None, on_warning=lambda _m: None)
    wire = SlowWire()
    await send(s.connect(wire), {**HELLO, "token": "t"})
    await settle()
    assert [entry if isinstance(entry, tuple) else entry["code"] for entry in wire.log] == [
        "unauthorized",
        ("close", 1008, "unauthorized"),
    ]


async def test_closes_a_session_that_does_not_read_with_1013_too_slow() -> None:
    s = Server(limits={"max_buffered_bytes": 200})
    wire = SlowWire()
    session, _ = await joined(s, wire)
    wire.gate.clear()
    session.send_message({"type": "pong", "ref": "p0"})
    await settle()
    # p0 is on the wire now. The frames after it fill the outbox.
    for i in range(1, 21):
        session.send_message({"type": "pong", "ref": f"p{i}"})
    await settle()
    assert session.is_open is False
    assert session.rooms == set()
    wire.gate.set()
    await session.flush()
    # The frames that wait go nowhere: the client is too slow, and it syncs again at the reconnect.
    assert wire.frames == [{"type": "pong", "ref": "p0"}]
    assert wire.closed == (1013, "too slow")


async def test_a_relay_cannot_go_before_the_ack_of_a_join() -> None:
    class SlowCursor(MemoryFeedLog):
        def __init__(self) -> None:
            super().__init__(clock=lambda: 0)
            self.gate = asyncio.Event()
            self.slow = False

        async def cursor(self, room: str) -> str:
            if self.slow:
                await self.gate.wait()
            return await super().cursor(room)

    log = SlowCursor()
    s = Server(feed_log=log)
    b, _ = await joined(s)
    wire = Wire()
    a = s.connect(wire)
    await send(a, HELLO)
    wire.frames.clear()
    log.slow = True
    joining = asyncio.create_task(a.receive(json.dumps({"type": "join", "id": "ja", "room": "n"})))
    await settle()
    # The fanout has the member now, and the join waits for the cursor.
    await send(b, {"type": "write", "id": "w1", "room": "n", "op": note("x")})
    await send(b, {"type": "awareness", "room": "n", "state": {"typing": True}})
    assert wire.frames == []
    log.slow = False
    log.gate.set()
    await joining
    await settle()
    assert [f["type"] for f in wire.frames] == ["ack", "feed", "awareness"]
    assert wire.frames[0] == {"type": "ack", "ref": "ja", "cursor": "c1"}


async def test_sends_the_replay_of_a_join_before_the_relays_that_wait() -> None:
    gate = asyncio.Event()

    class SlowSince(MemoryFeedLog):
        async def since(self, room: str, seq: int) -> list[tuple[int, Any]] | None:
            entries = await super().since(room, seq)
            await gate.wait()
            return entries

    s = Server(feed_log=SlowSince(clock=lambda: 0))
    await s.publish("n", note("old")["document"])
    b, _ = await joined(s)
    wire = Wire()
    a = s.connect(wire)
    await send(a, HELLO)
    wire.frames.clear()
    joining = asyncio.create_task(
        a.receive(json.dumps({"type": "join", "id": "ja", "room": "n", "since": "c0"}))
    )
    await settle()
    await send(b, {"type": "write", "id": "w1", "room": "n", "op": note("new")})
    gate.set()
    await joining
    await settle()
    assert [(f["type"], f.get("cursor")) for f in wire.frames] == [
        ("ack", "c1"),
        ("feed", "c1"),
        ("feed", "c2"),
    ]


async def test_runs_a_plain_hook_or_store_through_run_sync_and_awaits_an_async_hook() -> None:
    through: list[str] = []

    def run_sync(fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Awaitable[Any]:
        through.append(getattr(fn, "__name__", type(fn).__name__))

        async def run() -> Any:
            return fn(*args, **kwargs)

        return run()

    class PlainFeedLog:
        def __init__(self) -> None:
            self.ops: list[Any] = []

        def append(self, room: str, ops: list[Any]) -> str:
            self.ops.extend(ops)
            return f"c{len(self.ops)}"

        def cursor(self, room: str) -> str:
            return f"c{len(self.ops)}"

        def since(self, room: str, seq: int) -> list[tuple[int, Any]] | None:
            return [(i + 1, op) for i, op in enumerate(self.ops) if i + 1 > seq]

    def authenticate(token: str) -> dict[str, str]:
        return {"id": token}

    async def authorize(_user: Any, _room: str, _action: str) -> bool:
        return True

    class HandleWrite:
        async def __call__(self, _write: dict[str, Any]) -> dict[str, Any]:
            return {"ok": True}

    s = Server(
        authenticate=authenticate,
        authorize=authorize,
        handle_write=HandleWrite(),
        feed_log=PlainFeedLog(),
        run_sync=run_sync,
    )
    wire = Wire()
    session = s.connect(wire)
    await send(session, {**HELLO, "token": "u1"})
    await send(session, {"type": "join", "id": "j", "room": "n"})
    wire.frames.clear()
    await send(session, {"type": "write", "id": "w1", "room": "n", "op": note("x")})
    assert wire.next() == {"type": "ack", "ref": "w1", "cursor": "c1"}
    assert through == ["authenticate", "cursor", "append"]


async def test_awaits_the_result_of_a_plain_function_that_gives_a_coroutine() -> None:
    async def allow(room: str) -> bool:
        await asyncio.sleep(0)
        return room == "n"

    s = Server(authorize=lambda _user, room, _action: allow(room))
    _, wire = await joined(s)
    session = s.connect(wire)
    await send(session, HELLO)
    await send(session, {"type": "join", "id": "j2", "room": "other"})
    assert wire.frames[-1]["code"] == "forbidden"


async def test_ignores_the_frames_and_the_messages_after_the_wire_closed() -> None:
    s = Server()
    wire = Wire()
    session = s.connect(wire)
    await send(session, HELLO)
    wire.frames.clear()
    session.send_message({"type": "pong", "ref": "queued"})
    await session.closed()
    await send(session, {"type": "ping", "id": "p1"})
    session.send_message({"type": "pong", "ref": "late"})
    await session.flush()
    # The peer closed the wire, so the frame that waited goes nowhere.
    assert wire.frames == []
    assert wire.closed is None


async def test_ends_the_session_when_the_wire_fails() -> None:
    errors: list[BaseException] = []
    ended: list[dict[str, Any]] = []

    class BrokenWire(Wire):
        async def send_text(self, text: str) -> None:
            raise ConnectionError("the peer went away")

    s = Server(on_error=errors.append, on_session_end=ended.append)
    session = s.connect(BrokenWire())
    await send(session, HELLO)
    await settle()
    assert [str(e) for e in errors] == ["the peer went away"]
    assert session.is_open is False
    assert len(ended) == 1


async def test_takes_a_sink_with_plain_methods() -> None:
    class PlainSink:
        def __init__(self) -> None:
            self.texts: list[str] = []
            self.closes: list[tuple[int, str]] = []

        def send_text(self, text: str) -> None:
            self.texts.append(text)

        def close(self, code: int, reason: str) -> None:
            self.closes.append((code, reason))

    sink = PlainSink()
    session = Server().connect(sink)
    await send(session, {"type": "hello", "versions": [99]})
    assert json.loads(sink.texts[0])["code"] == "unsupported-version"
    assert sink.closes == [(1002, "unsupported version")]


async def test_runs_one_awareness_sweep_task() -> None:
    now = [0.0]
    s = Server(awareness_timeout=10, clock=lambda: now[0])
    a, _ = await joined(s)
    _, watcher = await joined(s)
    await send(a, {"type": "awareness", "room": "n", "state": {"typing": True}})
    watcher.frames.clear()
    task = s.start_awareness_sweep(every=0.01)
    assert s.start_awareness_sweep(every=0.01) is task
    now[0] = 11
    await asyncio.sleep(0.05)
    await settle()
    assert watcher.frames == [{"type": "awareness", "room": "n", "clientId": a.id, "state": None}]
    await s.stop_awareness_sweep()
    assert task.done()
    await s.stop_awareness_sweep()


async def test_gives_an_error_of_the_sweep_to_on_error_and_keeps_the_task() -> None:
    errors: list[BaseException] = []
    calls = [0]

    def clock() -> float:
        calls[0] += 1
        if calls[0] == 1:
            raise RuntimeError("clock")
        return 0.0

    s = Server(clock=clock, on_error=errors.append)
    task = s.start_awareness_sweep(every=0.01)
    await asyncio.sleep(0.05)
    assert [str(e) for e in errors] == ["clock"]
    assert not task.done()
    await s.stop_awareness_sweep()


def test_warns_with_warnings_warn_by_default() -> None:
    with pytest.warns(UserWarning, match="authorize"):
        Server(authenticate=lambda _token: None)


async def test_accepts_a_frame_as_bytes() -> None:
    wire = Wire()
    session = Server().connect(wire)
    await session.receive(json.dumps(HELLO).encode("utf-8"))
    await settle()
    assert wire.next()["type"] == "welcome"


async def test_cuts_the_text_of_a_parse_error_to_200_characters() -> None:
    wire = Wire()
    session = Server().connect(wire)
    key = "k" * 250
    await send(session, HELLO)
    await session.receive('{"type":"awareness","room":"n","state":{"' + key + '":1e999}}')
    await settle()
    error = wire.frames[-1]
    assert error["code"] == "invalid-message"
    assert len(error["message"]) == 200
    assert "ref" not in error
