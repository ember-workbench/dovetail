"""The Channels consumer: each WebSocket text frame is one frame of the protocol."""

from __future__ import annotations

import asyncio
import json
from typing import Any

import pytest
from channels.layers import get_channel_layer
from channels.testing import WebsocketCommunicator

import dovetail_django
from dovetail_django.consumer import DovetailConsumer
from dovetail_django.fanout import group_name
from tests.app.models import BlogPost

pytestmark = pytest.mark.django_db(transaction=True)


class Client:
    def __init__(self, communicator: WebsocketCommunicator) -> None:
        self.wire = communicator

    async def send(self, message: dict[str, Any]) -> None:
        await self.wire.send_to(text_data=json.dumps(message))

    async def next(self) -> dict[str, Any]:
        message: dict[str, Any] = json.loads(await self.wire.receive_from(timeout=2))
        return message

    async def join(self, room: str, id: str = "j") -> dict[str, Any]:
        await self.send({"type": "join", "id": id, "room": room})
        return await self.next()


async def connect(token: str | None = "u1") -> tuple[Client, dict[str, Any]]:
    communicator = WebsocketCommunicator(DovetailConsumer.as_asgi(), "/ws/dovetail/")
    connected, _ = await communicator.connect()
    assert connected
    client = Client(communicator)
    hello: dict[str, Any] = {"type": "hello", "versions": [1]}
    if token is not None:
        hello["token"] = token
    await client.send(hello)
    return client, await client.next()


def note(title: str) -> dict[str, Any]:
    return {"op": "upsert", "document": {"data": {"type": "note", "id": "1", "attributes": {"title": title}}}}


async def test_speaks_the_protocol_over_a_websocket() -> None:
    client, welcome = await connect("u1")
    assert welcome["type"] == "welcome" and welcome["user"] == {"id": "u1"}
    ack = await client.join("note:1")
    assert ack == {"type": "ack", "ref": "j", "cursor": "c0"}
    await client.wire.disconnect()


async def test_runs_a_write_hook_that_uses_the_orm_and_feeds_the_other_members() -> None:
    a, _ = await connect("u1")
    b, _ = await connect("u2")
    await a.join("note:1")
    await b.join("note:1")
    await a.send({"type": "write", "id": "w1", "room": "note:1", "op": note("Plan")})
    ack = await a.next()
    assert ack["type"] == "ack" and ack["ref"] == "w1"
    attributes = ack["document"]["data"]["attributes"]
    assert attributes["editedBy"] == "u1"
    assert await BlogPost.objects.filter(pk=attributes["pk"], title="Plan").aexists()
    feed = await b.next()
    assert feed["type"] == "feed" and feed["room"] == "note:1"
    assert feed["ops"][0]["document"]["data"]["attributes"]["title"] == "Plan"
    assert await a.wire.receive_nothing(timeout=0.1)
    await a.wire.disconnect()
    await b.wire.disconnect()


async def test_feeds_a_publish_of_the_app_to_the_members() -> None:
    client, _ = await connect()
    await client.join("note:7")
    cursor = await dovetail_django.apublish("note:7", {"data": {"type": "note", "id": "7"}})
    feed = await client.next()
    assert feed["cursor"] == cursor
    assert feed["ops"] == [{"op": "upsert", "document": {"data": {"type": "note", "id": "7"}}}]
    await client.wire.disconnect()


async def test_answers_a_binary_frame_with_invalid_message() -> None:
    client, _ = await connect()
    await client.wire.send_to(bytes_data=b'{"type":"ping","id":"p"}')
    error = await client.next()
    assert error["type"] == "error" and error["code"] == "invalid-message"
    await client.wire.disconnect()


async def test_closes_the_websocket_with_the_code_of_the_server() -> None:
    client, error = await connect("bad")
    assert error["type"] == "error" and error["code"] == "unauthorized"
    closed = await client.wire.receive_output(timeout=2)
    assert closed["type"] == "websocket.close"
    assert closed["code"] == 1008


async def test_a_disconnect_leaves_each_room() -> None:
    client, _ = await connect()
    await client.join("note:1", "j1")
    await client.join("note:2", "j2")
    layer = get_channel_layer()
    assert group_name("note:1") in layer.groups
    await client.wire.disconnect()
    await asyncio.sleep(0)
    assert dovetail_django.get_fanout().members() == 0
    assert group_name("note:1") not in layer.groups
    assert group_name("note:2") not in layer.groups


async def test_starts_the_sweeps_of_the_process() -> None:
    client, _ = await connect()
    assert dovetail_django.server()._sweeper is not None
    assert len(dovetail_django._tasks) == 1
    other, _ = await connect("u2")
    assert len(dovetail_django._tasks) == 1
    await client.wire.disconnect()
    await other.wire.disconnect()
