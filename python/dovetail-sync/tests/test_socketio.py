"""The adapter for a python-socketio AsyncServer, on a fake server. No test uses the network."""

from __future__ import annotations

import asyncio
import json
from typing import Any

import pytest
import socketio

from dovetail_sync.server import Server
from dovetail_sync.socketio import attach

from .support import settle

NAMESPACE = "/dovetail"
ENOUGH = 2 * 1024 * 1024 + 4096


class FakeEngine:
    def __init__(self, max_http_buffer_size: int) -> None:
        self.max_http_buffer_size = max_http_buffer_size


class FakeSocketServer:
    """The parts of a python-socketio AsyncServer that the adapter uses. It records each call."""

    def __init__(self, max_http_buffer_size: int = ENOUGH) -> None:
        self.eio = FakeEngine(max_http_buffer_size)
        self.handlers: dict[str, dict[str, Any]] = {}
        # Each emit and each disconnect, in order.
        self.log: list[tuple[Any, ...]] = []

    def on(self, event: str, handler: Any = None, namespace: str | None = None) -> None:
        self.handlers.setdefault(namespace or "/", {})[event] = handler

    async def emit(
        self, event: str, data: Any = None, to: str | None = None, namespace: str | None = None
    ) -> None:
        self.log.append(("emit", event, data, to, namespace))

    async def disconnect(self, sid: str, namespace: str | None = None) -> None:
        self.log.append(("disconnect", sid, namespace))
        # The real server calls the disconnect handler of the namespace.
        handler = self.handlers.get(namespace or "/", {}).get("disconnect")
        if handler is not None:
            await handler(sid, "server namespace disconnect")

    async def trigger(self, event: str, *args: Any) -> Any:
        result = await self.handlers[NAMESPACE][event](*args)
        await settle()
        return result

    def frames(self, sid: str) -> list[dict[str, Any]]:
        return [json.loads(e[2]) for e in self.log if e[0] == "emit" and e[1] == "dovetail" and e[3] == sid]


def hello(token: str = "t") -> str:
    return json.dumps({"type": "hello", "versions": [1], "token": token})


async def test_refuses_a_buffer_limit_that_cannot_hold_the_largest_frame() -> None:
    sio = FakeSocketServer(max_http_buffer_size=1_000_000)
    with pytest.raises(ValueError, match=r"max_http_buffer_size=2101248"):
        attach(Server(), sio)
    small = Server(limits={"max_message_bytes": 1000})
    attach(small, FakeSocketServer(max_http_buffer_size=2 * 1000 + 4096))
    with pytest.raises(ValueError, match="max_http_buffer_size=6096 "):
        attach(small, FakeSocketServer(max_http_buffer_size=2 * 1000 + 4095))


async def test_sends_each_frame_as_one_event_with_one_string_to_the_socket() -> None:
    sio = FakeSocketServer()
    attach(Server(), sio)
    await sio.trigger("connect", "sid1", {}, None)
    await sio.trigger("dovetail", "sid1", hello())
    await sio.trigger("dovetail", "sid1", json.dumps({"type": "ping", "id": "p1"}))
    assert sio.log[1] == ("emit", "dovetail", '{"type":"pong","ref":"p1"}', "sid1", NAMESPACE)
    frames = sio.frames("sid1")
    assert [f["type"] for f in frames] == ["welcome", "pong"]


async def test_runs_the_frames_in_order_when_each_event_has_its_own_task() -> None:
    # python-socketio runs each event in its own task by default (`async_handlers=True`).
    async def authorize(_user: Any, room: str, _action: str) -> bool:
        await asyncio.sleep(0.01 if room == "r0" else 0)
        return True

    sio = FakeSocketServer()
    attach(Server(authorize=authorize), sio)
    await sio.trigger("connect", "sid1", {}, None)
    await sio.trigger("dovetail", "sid1", hello())
    on_frame = sio.handlers[NAMESPACE]["dovetail"]
    joins = [json.dumps({"type": "join", "id": f"j{i}", "room": f"r{i}"}) for i in range(5)]
    await asyncio.gather(*(asyncio.ensure_future(on_frame("sid1", join)) for join in joins))
    await settle()
    assert [f["ref"] for f in sio.frames("sid1") if f["type"] == "ack"] == [f"j{i}" for i in range(5)]


async def test_answers_an_argument_that_is_not_a_string_with_invalid_message() -> None:
    sio = FakeSocketServer()
    attach(Server(), sio)
    await sio.trigger("connect", "sid1", {})
    for args in ([{"type": "ping", "id": "p1"}], [b"bytes"], [], [hello(), "extra"]):
        await sio.trigger("dovetail", "sid1", *args)
    assert [(f["type"], f["code"]) for f in sio.frames("sid1")] == [("error", "invalid-message")] * 4


async def test_sends_the_close_event_with_the_code_after_the_frames_before_it_then_disconnects() -> None:
    sio = FakeSocketServer()
    attach(Server(authenticate=lambda _token: None, on_warning=lambda _m: None), sio)
    await sio.trigger("connect", "sid1", {}, None)
    await sio.trigger("dovetail", "sid1", hello("bad"))
    kinds = [(e[0], e[1]) for e in sio.log]
    assert kinds == [("emit", "dovetail"), ("emit", "dovetail:close"), ("disconnect", "sid1")]
    assert json.loads(sio.log[0][2])["code"] == "unauthorized"
    assert sio.log[1][2:] == ({"code": 1008, "reason": "unauthorized"}, "sid1", NAMESPACE)
    assert sio.log[2] == ("disconnect", "sid1", NAMESPACE)


async def test_ends_the_session_on_disconnect() -> None:
    ended: list[dict[str, Any]] = []
    sio = FakeSocketServer()
    attach(Server(on_session_end=ended.append), sio)
    for sid in ("a", "b"):
        await sio.trigger("connect", sid, {}, None)
        await sio.trigger("dovetail", sid, hello())
        await sio.trigger("dovetail", sid, json.dumps({"type": "join", "id": "j", "room": "n"}))
    await sio.trigger(
        "dovetail", "a", json.dumps({"type": "awareness", "room": "n", "state": {"typing": True}})
    )
    await sio.trigger("disconnect", "a", "client namespace disconnect")
    assert [e["rooms"] for e in ended] == [["n"]]
    assert [f["state"] for f in sio.frames("b") if f["type"] == "awareness"] == [{"typing": True}, None]
    # A frame after the disconnect goes nowhere.
    await sio.trigger("dovetail", "a", json.dumps({"type": "ping", "id": "late"}))
    assert all(f.get("ref") != "late" for f in sio.frames("a"))


async def test_takes_its_own_names_for_the_namespace_and_the_events() -> None:
    sio = FakeSocketServer()
    attach(Server(), sio, namespace="/sync", event="frame", close_event="frame:close")
    assert set(sio.handlers["/sync"]) == {"connect", "frame", "disconnect"}
    await sio.handlers["/sync"]["connect"]("sid1", {}, None)
    await sio.handlers["/sync"]["frame"]("sid1", json.dumps({"type": "hello", "versions": [99]}))
    await settle()
    assert [(e[0], e[1], e[-1]) for e in sio.log] == [
        ("emit", "frame", "/sync"),
        ("emit", "frame:close", "/sync"),
        ("disconnect", "sid1", "/sync"),
    ]


async def test_detach_removes_the_handlers_and_closes_each_session() -> None:
    ended: list[dict[str, Any]] = []
    sio = FakeSocketServer()
    sio.on("other", lambda *_args: None, namespace=NAMESPACE)
    detach = attach(Server(on_session_end=ended.append), sio)
    await sio.trigger("connect", "sid1", {}, None)
    await sio.trigger("dovetail", "sid1", hello())
    await detach()
    await settle()
    assert set(sio.handlers[NAMESPACE]) == {"other"}
    assert ("emit", "dovetail:close", {"code": 1001, "reason": "server closed"}, "sid1", NAMESPACE) in sio.log
    assert ("disconnect", "sid1", NAMESPACE) in sio.log
    assert len(ended) == 1
    await detach()


async def test_fits_the_handlers_and_the_calls_of_a_real_async_server(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sio = socketio.AsyncServer(async_mode="asgi", max_http_buffer_size=ENOUGH)
    emits: list[tuple[Any, ...]] = []

    async def emit(
        event: str, data: Any = None, to: str | None = None, namespace: str | None = None, **_kw: Any
    ) -> None:
        emits.append((event, data, to, namespace))

    monkeypatch.setattr(sio, "emit", emit)
    attach(Server(), sio)
    # The real dispatch of python-socketio: connect with an `auth` argument, an event, a disconnect.
    await sio._trigger_event("connect", NAMESPACE, "sid1", {}, None)
    await sio._trigger_event("dovetail", NAMESPACE, "sid1", hello())
    await settle()
    assert [(e[0], json.loads(e[1])["type"], e[2], e[3]) for e in emits] == [
        ("dovetail", "welcome", "sid1", NAMESPACE)
    ]
    await sio._trigger_event("disconnect", NAMESPACE, "sid1", sio.reason.CLIENT_DISCONNECT)
    with pytest.raises(ValueError, match="max_http_buffer_size"):
        attach(Server(), socketio.AsyncServer(async_mode="asgi"))
