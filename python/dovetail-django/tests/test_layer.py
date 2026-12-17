import asyncio

import pytest
from dovetail_sync.server import Server

from dovetail_django.layer import ChannelLayerFanout, LayerBus, LayerLink
from tests.conftest import connect, send


@pytest.fixture
async def processes():
    """Two servers on one channel layer, as two processes of an app."""
    links = [LayerLink("default"), LayerLink("default")]
    yield [Server(fanout=ChannelLayerFanout(link)) for link in links]
    for link in links:
        link.stop()


UPSERT = {"op": "upsert", "document": {"data": {"type": "note", "id": "1"}}}


class TestChannelLayerFanout:
    async def test_sends_a_broadcast_to_the_members_in_each_process(self, processes):
        first, second = processes
        _, a = await connect(first, room="note:1")
        _, b = await connect(second, room="note:1")
        _, other = await connect(second, room="note:2")
        await first.publish("note:1", {"data": {"type": "note", "id": "1"}})
        assert (await a.next())["type"] == "feed"
        assert (await b.next())["ops"] == [UPSERT]
        await asyncio.sleep(0.02)
        assert other.frames == []

    async def test_does_not_send_a_write_back_to_its_session(self, processes):
        first, second = processes
        session, a = await connect(first, room="n")
        _, b = await connect(second, room="n")
        await send(session, {"type": "write", "id": "w", "room": "n", "op": UPSERT})
        assert (await a.next())["ref"] == "w"
        assert (await b.next())["type"] == "feed"
        await asyncio.sleep(0.02)
        assert a.frames == []

    async def test_stops_at_the_leave_and_at_the_end_of_the_session(self, processes):
        first, second = processes
        left, a = await connect(first, room="n")
        ended, b = await connect(first, room="n")
        _, c = await connect(second, room="n")
        await send(left, {"type": "leave", "id": "l", "room": "n"})
        await a.next()
        await ended.closed()
        await second.publish("n", {"data": {"type": "note", "id": "1"}})
        await c.next()
        await asyncio.sleep(0.02)
        assert a.frames == [] and b.frames == []
        assert first._fanout._link.groups == 0

    async def test_keeps_the_order_of_the_frames_of_a_room(self, processes):
        first, second = processes
        _, b = await connect(second, room="n")
        for index in range(50):
            await first.publish("n", {"data": {"type": "note", "id": str(index)}})
        ids = [(await b.next())["ops"][0]["document"]["data"]["id"] for _ in range(50)]
        assert ids == [str(index) for index in range(50)]

    async def test_takes_a_room_name_that_is_not_a_group_name(self, processes):
        first, second = processes
        room = "café/notes: é " + "x" * 150
        _, b = await connect(second, room=room)
        await first.publish(room, {"data": {"type": "note", "id": "1"}})
        assert (await b.next())["room"] == room


class TestLayerBus:
    async def test_gives_each_message_to_the_listeners_of_each_process(self):
        links = [LayerLink("default"), LayerLink("default")]
        first, second = LayerBus(links[0]), LayerBus(links[1])
        seen = []
        unsubscribe = await second.subscribe(seen.append)
        await first.publish({"connection": "c", "auth": "a", "text": "t"})
        await asyncio.sleep(0.02)
        assert seen == [{"connection": "c", "auth": "a", "text": "t"}]
        unsubscribe()
        await asyncio.sleep(0.02)
        await first.publish({"connection": "c", "auth": "a", "text": "again"})
        await asyncio.sleep(0.02)
        assert len(seen) == 1
        for link in links:
            link.stop()
