import asyncio

import pytest
from django.core.exceptions import ImproperlyConfigured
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

    async def test_sends_a_change_that_comes_during_the_snapshot_read_after_the_snapshot(self, processes):
        server = processes[0]
        lock = {"type": "lock", "id": "a"}

        async def provider(room, user):
            # The provider read the lock, and then the lock ended before the snapshot went out.
            await server.remove(room, lock)
            await asyncio.sleep(0.05)
            return [{"data": lock}]

        server.snapshot(provider)
        _, a = await connect(server, room="lock:1")
        # The old state first, then the change: the member ends with the newest state.
        assert [(await a.next())["ops"][0]["op"] for _ in range(2)] == ["upsert", "delete"]
        # A later change goes out at once.
        await server.publish("lock:1", {"data": lock})
        assert (await a.next())["ops"][0]["op"] == "upsert"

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


class SlowLayer:
    """A layer that takes time for each change of a group, as a Redis server, and can fail."""

    def __init__(self):
        self.groups = {}
        self.fail = False

    async def new_channel(self, prefix):
        return f"{prefix}!1"

    async def receive(self, channel):
        await asyncio.Event().wait()

    async def group_add(self, group, channel):
        await asyncio.sleep(0.01)
        if self.fail:
            raise ConnectionError("the layer is down")
        self.groups.setdefault(group, set()).add(channel)

    async def group_discard(self, group, channel):
        await asyncio.sleep(0.03)
        self.groups.get(group, set()).discard(channel)


class SlowLink(LayerLink):
    layer = SlowLayer()


@pytest.fixture
async def slow():
    SlowLink.layer = SlowLayer()
    link = SlowLink()
    yield link
    link.stop()


class TestLayerLink:
    async def test_a_second_subscriber_waits_until_the_group_is_live(self, slow):
        live = []

        async def subscribe():
            await slow.subscribe("g", lambda message: None)
            live.append(bool(slow.layer.groups.get("g")))

        await asyncio.gather(subscribe(), subscribe())
        assert live == [True, True]

    async def test_a_group_is_live_when_a_member_comes_while_the_last_one_leaves(self, slow):
        def first(message): ...

        await slow.subscribe("g", first)
        leaving = asyncio.ensure_future(slow.unsubscribe("g", first))
        await asyncio.sleep(0)
        await slow.subscribe("g", lambda message: None)
        await leaving
        assert slow.layer.groups["g"] == {"dovetail!1"}
        assert slow.groups == 1

    async def test_a_join_that_failed_can_be_sent_again(self, slow):
        server = Server(fanout=ChannelLayerFanout(slow), on_error=lambda error: None)
        session, wire = await connect(server)
        slow.layer.fail = True
        await send(session, {"type": "join", "id": "j1", "room": "n"})
        assert (await wire.next())["code"] == "internal"
        assert slow.groups == 0
        slow.layer.fail = False
        await send(session, {"type": "join", "id": "j2", "room": "n"})
        assert (await wire.next())["type"] == "ack"
        assert list(slow.layer.groups.values()) == [{"dovetail!1"}]

    async def test_a_group_stays_live_until_its_last_handler_goes(self, slow):
        await slow.subscribe("g", print)
        await slow.subscribe("g", repr)
        await slow.unsubscribe("g", print)
        assert (slow.groups, slow.layer.groups["g"]) == (1, {"dovetail!1"})
        await slow.unsubscribe("g", repr)
        assert (slow.groups, slow.layer.groups["g"]) == (0, set())

    async def test_unsubscribe_ignores_a_handler_that_it_does_not_have(self, slow):
        await slow.subscribe("g", print)
        await slow.unsubscribe("g", repr)
        await slow.unsubscribe("other", print)
        assert slow.groups == 1

    async def test_adds_the_channel_to_each_group_again(self):
        link = SlowLink(refresh=0.01)
        await link.subscribe("g", print)
        link.layer.groups.clear()
        await asyncio.sleep(0.05)
        assert link.layer.groups["g"] == {"dovetail!1"}
        link.stop()


class TestListen:
    async def test_goes_on_after_a_failure_of_the_layer_and_of_a_handler(self, monkeypatch):
        messages = [
            ConnectionError("down"),
            {"group": "g", "n": 1},
            {"group": "other"},
            {"group": "g", "n": 2},
        ]
        sleep = asyncio.sleep
        monkeypatch.setattr("dovetail_django.layer.asyncio.sleep", lambda seconds: sleep(0))

        class Layer(SlowLayer):
            async def receive(self, channel):
                if not messages:
                    await asyncio.Event().wait()
                message = messages.pop(0)
                if isinstance(message, Exception):
                    raise message
                return message

        class Link(LayerLink):
            layer = Layer()

        link, seen = Link(), []

        def bad(message):
            raise ValueError("handler")

        await link.subscribe("g", bad)
        await link.subscribe("g", lambda message: seen.append(message["n"]))
        for _ in range(20):
            await sleep(0)
        assert seen == [1, 2]
        link.stop()

    def test_a_layer_that_is_not_in_the_settings_is_an_error(self):
        with pytest.raises(ImproperlyConfigured, match="no layer 'none'"):
            _ = LayerLink("none").layer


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
