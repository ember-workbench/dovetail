"""Socket.IO in a Django app: the same server, fanout and stores as the consumer."""

from __future__ import annotations

import asyncio
import json
from collections.abc import Callable
from typing import Any

import pytest
import socketio
from channels.layers import get_channel_layer

import dovetail_django
from dovetail_django.fanout import group_name
from dovetail_django.socketio import application, attach

pytestmark = pytest.mark.django_db(transaction=True)

NEED = 2 * 1024 * 1024 + 4096


class Recorder:
    """A python-socketio server with no network: it keeps each emit and each disconnect."""

    def __init__(self, buffer: int = NEED) -> None:
        self.sio = socketio.AsyncServer(async_mode="asgi", max_http_buffer_size=buffer)
        self.calls: list[tuple[Any, ...]] = []

        async def emit(event: str, data: Any = None, to: str | None = None, namespace: str | None = None) -> None:
            self.calls.append(("emit", event, json.loads(data) if event == "dovetail" else data, to, namespace))

        async def disconnect(sid: str, namespace: str | None = None) -> None:
            self.calls.append(("disconnect", sid, namespace))

        setattr(self.sio, "emit", emit)
        setattr(self.sio, "disconnect", disconnect)

    def handler(self, name: str) -> Callable[..., Any]:
        found: Callable[..., Any] = self.sio.handlers["/dovetail"][name]
        return found

    async def connect(self, sid: str) -> None:
        await self.handler("connect")(sid, {})

    async def send(self, sid: str, *args: Any) -> None:
        await self.handler("dovetail")(sid, *args)

    def frames(self, sid: str) -> list[dict[str, Any]]:
        return [call[2] for call in self.calls if call[0] == "emit" and call[1] == "dovetail" and call[3] == sid]


async def until(check: Callable[[], bool]) -> None:
    for _ in range(200):
        if check():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("the condition did not come true")


async def hello(recorder: Recorder, sid: str, token: str = "u1") -> None:
    await recorder.connect(sid)
    await recorder.send(sid, json.dumps({"type": "hello", "versions": [1], "token": token}))
    await until(lambda: len(recorder.frames(sid)) == 1)


def test_refuses_a_buffer_limit_that_cannot_hold_the_largest_frame() -> None:
    with pytest.raises(ValueError, match=f"max_http_buffer_size={NEED}"):
        attach(Recorder(buffer=1_000_000).sio)


def test_puts_socket_io_around_the_app_with_a_buffer_that_holds_each_frame() -> None:
    async def app(scope: Any, receive: Any, send: Any) -> None:
        return None

    made = application(app, cors_allowed_origins="*")
    assert isinstance(made, socketio.ASGIApp)
    assert made.other_asgi_app is app
    assert made.engineio_path == "/socket.io/"
    sio = made.engineio_server
    assert sio.eio.max_http_buffer_size == NEED
    assert "/dovetail" in sio.handlers


async def test_serves_the_frames_of_a_socket_and_its_relays_from_the_channel_layer() -> None:
    recorder = Recorder()
    detach = attach(recorder.sio)
    await hello(recorder, "a")
    assert recorder.frames("a")[0]["type"] == "welcome"
    await recorder.send("a", json.dumps({"type": "join", "id": "j", "room": "note:1"}))
    await until(lambda: len(recorder.frames("a")) == 2)
    assert recorder.frames("a")[1] == {"type": "ack", "ref": "j", "cursor": "c0"}
    cursor = await dovetail_django.apublish("note:1", {"data": {"type": "note", "id": "1"}})
    await until(lambda: len(recorder.frames("a")) == 3)
    assert recorder.frames("a")[2]["cursor"] == cursor
    await detach()


async def test_answers_a_frame_that_is_not_one_string_with_invalid_message() -> None:
    recorder = Recorder()
    detach = attach(recorder.sio)
    await hello(recorder, "a")
    await recorder.send("a", {"type": "ping"})
    await until(lambda: len(recorder.frames("a")) == 2)
    assert recorder.frames("a")[1]["code"] == "invalid-message"
    await detach()


async def test_sends_the_close_code_then_disconnects() -> None:
    recorder = Recorder()
    detach = attach(recorder.sio)
    await hello(recorder, "a", token="bad")
    assert recorder.frames("a")[0]["code"] == "unauthorized"
    await until(lambda: ("disconnect", "a", "/dovetail") in recorder.calls)
    close = [call for call in recorder.calls if call[1] == "dovetail:close"]
    assert close == [("emit", "dovetail:close", {"code": 1008, "reason": close[0][2]["reason"]}, "a", "/dovetail")]
    assert recorder.calls.index(close[0]) < recorder.calls.index(("disconnect", "a", "/dovetail"))
    await detach()


async def test_a_disconnect_leaves_each_room() -> None:
    recorder = Recorder()
    detach = attach(recorder.sio)
    await hello(recorder, "a")
    await recorder.send("a", json.dumps({"type": "join", "id": "j", "room": "note:1"}))
    await until(lambda: len(recorder.frames("a")) == 2)
    assert group_name("note:1") in get_channel_layer().groups
    await recorder.handler("disconnect")("a", "client disconnect")
    assert dovetail_django.get_fanout().members() == 0
    assert group_name("note:1") not in get_channel_layer().groups
    await detach()


async def test_detach_closes_each_open_socket_with_1001() -> None:
    recorder = Recorder()
    detach = attach(recorder.sio)
    await hello(recorder, "a")
    await detach()
    assert ("emit", "dovetail:close", {"code": 1001, "reason": "server closed"}, "a", "/dovetail") in recorder.calls
    assert "connect" not in recorder.sio.handlers["/dovetail"]
