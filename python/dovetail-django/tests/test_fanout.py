"""The fanout of a Django app: the relays of each room go through the channel layer.

The tests use the memory channel layer. Two fanouts on one layer are two processes.
"""

from __future__ import annotations

import asyncio
import re
from typing import Any

import pytest
from channels.layers import InMemoryChannelLayer

from dovetail_django.fanout import ChannelLayerFanout, group_name


class Sink:
    def __init__(self, channel_name: str) -> None:
        self.channel_name = channel_name


class Session:
    """A session of the core, as the fanout sees it."""

    def __init__(self, id: str, channel_name: str) -> None:
        self.id = id
        self.sink = Sink(channel_name)
        self.rooms: set[str] = set()
        self.sent: list[dict[str, Any]] = []
        self.closes: list[tuple[int, str]] = []

    def send_message(self, message: dict[str, Any]) -> None:
        self.sent.append(message)

    async def close(self, code: int, reason: str) -> None:
        self.closes.append((code, reason))


async def member(fanout: ChannelLayerFanout, layer: InMemoryChannelLayer, id: str, *rooms: str) -> Session:
    session = Session(id, await layer.new_channel())
    for room in rooms:
        session.rooms.add(room)
        await fanout.join(session, room, _nothing)
    return session


async def _nothing() -> None:
    return None


async def pump(layer: InMemoryChannelLayer, fanout: ChannelLayerFanout, *sessions: Session) -> None:
    """Gives each relay on the channel of each session to its fanout, as the consumer does."""
    for session in sessions:
        while True:
            try:
                event = await asyncio.wait_for(layer.receive(session.sink.channel_name), 0.02)
            except TimeoutError:
                break
            await fanout.receive(session.sink.channel_name, event)


def relay(room: str, n: int, stream: str = "p.1", seq: int | None = None, except_: str | None = None) -> dict[str, Any]:
    return {
        "type": "dovetail.relay",
        "room": room,
        "stream": stream,
        "seq": n if seq is None else seq,
        "except": except_,
        "message": {"type": "awareness", "room": room, "clientId": "c", "state": {"n": n}},
    }


def states(session: Session) -> list[int]:
    return [m["state"]["n"] for m in session.sent]


@pytest.fixture
def layer() -> InMemoryChannelLayer:
    return InMemoryChannelLayer()


def test_the_group_of_a_room_is_a_valid_name_of_fixed_length(layer: InMemoryChannelLayer) -> None:
    for room in ("note:1", "a room with spaces / ünïcode", "x" * 1000):
        name = group_name(room)
        assert re.fullmatch(r"dovetail\.[0-9a-f]{40}", name)
        layer.require_valid_group_name(name)
    assert group_name("note:1") != group_name("note:2")


async def test_join_adds_the_member_before_it_calls_ready(layer: InMemoryChannelLayer) -> None:
    fanout = ChannelLayerFanout(layer=layer)
    session = Session("s-1", await layer.new_channel())
    seen: list[bool] = []

    async def ready() -> None:
        seen.append(session.sink.channel_name in layer.groups[group_name("note:1")])

    await fanout.join(session, "note:1", ready)
    assert seen == [True]


async def test_delivers_to_each_member_in_each_process_and_skips_the_sender(layer: InMemoryChannelLayer) -> None:
    one = ChannelLayerFanout(layer=layer)
    two = ChannelLayerFanout(layer=layer)
    a = await member(one, layer, "s-a", "note:1")
    b = await member(two, layer, "s-b", "note:1")
    other = await member(two, layer, "s-c", "note:2")
    message = {"type": "feed", "room": "note:1", "cursor": "c1", "ops": []}
    await one.deliver("note:1", message, except_="s-a")
    await two.deliver("note:1", {**message, "cursor": "c2"})
    await pump(layer, one, a)
    await pump(layer, two, b, other)
    assert [m["cursor"] for m in a.sent] == ["c2"]
    assert [m["cursor"] for m in b.sent] == ["c1", "c2"]
    assert other.sent == []


async def test_leave_stops_the_relays_and_drops_the_ones_in_flight(layer: InMemoryChannelLayer) -> None:
    fanout = ChannelLayerFanout(layer=layer)
    a = await member(fanout, layer, "s-a", "note:1")
    await fanout.deliver("note:1", {"type": "pong", "ref": "in-flight"})
    await fanout.leave(a, "note:1")
    a.rooms.discard("note:1")
    await fanout.deliver("note:1", {"type": "pong", "ref": "after"})
    await pump(layer, fanout, a)
    assert a.sent == []
    assert group_name("note:1") not in layer.groups


async def test_keeps_an_early_relay_until_the_relays_before_it_come(layer: InMemoryChannelLayer) -> None:
    fanout = ChannelLayerFanout(layer=layer)
    a = await member(fanout, layer, "s-a", "r")
    channel = a.sink.channel_name
    await fanout.receive(channel, relay("r", 1))
    await fanout.receive(channel, relay("r", 3))
    await fanout.receive(channel, relay("r", 4))
    assert states(a) == [1]
    await fanout.receive(channel, relay("r", 2))
    assert states(a) == [1, 2, 3, 4]
    await asyncio.sleep(0.08)
    assert a.closes == []


async def test_counts_a_relay_of_its_own_session_and_does_not_send_it(layer: InMemoryChannelLayer) -> None:
    fanout = ChannelLayerFanout(layer=layer)
    a = await member(fanout, layer, "s-a", "r")
    channel = a.sink.channel_name
    await fanout.receive(channel, relay("r", 1))
    await fanout.receive(channel, relay("r", 3))
    await fanout.receive(channel, relay("r", 2, except_="s-a"))
    assert states(a) == [1, 3]


async def test_closes_with_1013_when_a_missing_relay_does_not_come(layer: InMemoryChannelLayer) -> None:
    fanout = ChannelLayerFanout(layer=layer, wait=0.05)
    a = await member(fanout, layer, "s-a", "r")
    channel = a.sink.channel_name
    await fanout.receive(channel, relay("r", 1))
    await fanout.receive(channel, relay("r", 3))
    await asyncio.sleep(0.1)
    assert a.closes == [(1013, "a relay was lost")]
    await fanout.receive(channel, relay("r", 2))
    assert states(a) == [1]


async def test_closes_with_1013_when_too_many_relays_wait(layer: InMemoryChannelLayer) -> None:
    fanout = ChannelLayerFanout(layer=layer, max_waiting=3)
    a = await member(fanout, layer, "s-a", "r", "s")
    channel = a.sink.channel_name
    await fanout.receive(channel, relay("r", 1))
    await fanout.receive(channel, relay("s", 1, stream="q.1"))
    for n in (3, 4):
        await fanout.receive(channel, relay("r", n))
    await fanout.receive(channel, relay("s", 3, stream="q.1"))
    assert a.closes == []
    await fanout.receive(channel, relay("s", 4, stream="q.1"))
    assert a.closes == [(1013, "too many relays out of order")]


async def test_the_first_relay_of_a_stream_sets_its_start(layer: InMemoryChannelLayer) -> None:
    fanout = ChannelLayerFanout(layer=layer, wait=0.05)
    a = await member(fanout, layer, "s-a", "r")
    channel = a.sink.channel_name
    # The member joined after relay 4 of this stream. Relay 5 is the first that it gets.
    await fanout.receive(channel, relay("r", 6, seq=6))
    await fanout.receive(channel, relay("r", 5, seq=5))
    await fanout.receive(channel, relay("r", 7, seq=7))
    assert states(a) == [6, 5, 7]
    await asyncio.sleep(0.08)
    assert a.closes == []


async def test_each_stream_of_a_room_has_its_own_order(layer: InMemoryChannelLayer) -> None:
    fanout = ChannelLayerFanout(layer=layer)
    a = await member(fanout, layer, "s-a", "r")
    channel = a.sink.channel_name
    await fanout.receive(channel, relay("r", 1, stream="p.1", seq=1))
    await fanout.receive(channel, relay("r", 2, stream="q.7", seq=40))
    await fanout.receive(channel, relay("r", 3, stream="p.1", seq=2))
    await fanout.receive(channel, relay("r", 4, stream="q.7", seq=41))
    assert states(a) == [1, 2, 3, 4]


async def test_a_sender_forgets_old_rooms_and_starts_a_new_stream(layer: InMemoryChannelLayer) -> None:
    fanout = ChannelLayerFanout(layer=layer, max_rooms=2)
    a = await member(fanout, layer, "s-a", "a")
    for room in ("a", "a", "b", "c", "a"):
        await fanout.deliver(room, {"type": "pong", "ref": room})
    events: list[dict[str, Any]] = []
    while True:
        try:
            events.append(await asyncio.wait_for(layer.receive(a.sink.channel_name), 0.02))
        except TimeoutError:
            break
    assert [(e["seq"]) for e in events] == [1, 2, 1]
    assert events[0]["stream"] == events[1]["stream"] != events[2]["stream"]
    for event in events:
        await fanout.receive(a.sink.channel_name, event)
    assert [m["ref"] for m in a.sent] == ["a", "a", "a"]
    assert a.closes == []


async def test_a_relay_for_an_unknown_channel_or_a_closed_session_goes_nowhere(layer: InMemoryChannelLayer) -> None:
    fanout = ChannelLayerFanout(layer=layer, max_waiting=1)
    await fanout.receive("specific.nobody", relay("r", 1))
    a = await member(fanout, layer, "s-a", "r")
    channel = a.sink.channel_name
    await fanout.receive(channel, relay("r", 1))
    await fanout.receive(channel, relay("r", 3))
    await fanout.receive(channel, relay("r", 4))
    assert a.closes == [(1013, "too many relays out of order")]
    await fanout.receive(channel, relay("r", 2))
    await fanout.receive(channel, relay("r", 5))
    assert states(a) == [1]
    assert a.closes == [(1013, "too many relays out of order")]


async def test_adds_each_membership_again_when_the_refresh_is_due(layer: InMemoryChannelLayer) -> None:
    now = [0.0]
    fanout = ChannelLayerFanout(layer=layer, refresh_every=60, clock=lambda: now[0])
    a = await member(fanout, layer, "s-a", "r", "s")
    b = await member(fanout, layer, "s-b", "r")
    await fanout.leave(b, "r")
    layer.groups.clear()
    now[0] = 59
    await fanout.sweep()
    assert layer.groups == {}
    now[0] = 60
    await fanout.sweep()
    assert set(layer.groups) == {group_name("r"), group_name("s")}
    assert set(layer.groups[group_name("r")]) == {a.sink.channel_name}
    await fanout.leave(a, "r")
    await fanout.leave(a, "s")
    assert fanout.members() == 0


async def test_adds_each_membership_again_at_each_sweep_by_default(layer: InMemoryChannelLayer) -> None:
    fanout = ChannelLayerFanout(layer=layer)
    a = await member(fanout, layer, "s-a", "r")
    layer.groups.clear()
    await fanout.sweep()
    assert set(layer.groups[group_name("r")]) == {a.sink.channel_name}
