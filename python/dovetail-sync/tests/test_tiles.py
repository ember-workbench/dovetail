import math

import pytest

from dovetail_sync import tiles
from dovetail_sync.tiles import Board, MemoryTileStore

from .conftest import connect


class Clock:
    def __init__(self):
        self.now = 1796979600.0

    def __call__(self):
        return self.now


class Meter:
    """The part of the OpenTelemetry metrics API that the board uses."""

    def __init__(self):
        self.calls = []

    def get_meter(self, name):
        self.calls.append(("meter", name))
        return self

    def create_gauge(self, name, description=""):
        self.calls.append(("gauge", name, description))
        return self

    def set(self, value, attributes=None):
        self.calls.append(("set", value, attributes))


@pytest.fixture
def clock():
    return Clock()


@pytest.fixture
def timers():
    return []


@pytest.fixture
def board(server, clock, timers):
    return Board(
        server, clock=clock, throttle=0, otel=None, timer=lambda wait, run: timers.append((wait, run))
    )


def seen(wire):
    """The feed operations that a wire got, and takes them off the wire."""
    found = [op for frame in wire.frames if frame["type"] == "feed" for op in frame["ops"]]
    wire.frames.clear()
    return found


def values(wire):
    return [op["document"]["data"]["attributes"]["value"] for op in seen(wire) if "document" in op]


class TestContract:
    def test_gives_the_room_of_a_dashboard(self):
        assert tiles.room("sales") == "dashboard:sales"
        with pytest.raises(ValueError):
            tiles.room("")

    def test_has_the_type_and_the_statuses_of_the_protocol(self):
        assert tiles.TYPE == "tile"
        assert tiles.STATUSES == ("ok", "warn", "critical")
        assert tiles.MAX_SERIES == 120


class TestSet:
    async def test_publishes_a_new_tile_to_the_room_of_its_dashboard(self, server, board):
        _, wire, _ = await connect(server, "u1", room="dashboard:sales")
        tile = await board.set("orders", dashboard="sales", label="Orders today", value=120)
        assert tile == {
            "type": "tile",
            "id": "orders",
            "attributes": {
                "label": "Orders today",
                "value": 120,
                "unit": None,
                "description": None,
                "previous": None,
                "series": [120],
                "status": None,
                "position": 0,
                "updatedAt": "2026-12-11T09:00:00.000Z",
            },
        }
        assert [op["document"]["data"] for op in seen(wire)] == [tile]

    async def test_needs_a_label_a_room_and_a_value_that_a_tile_can_have(self, board):
        with pytest.raises(ValueError, match="label"):
            await board.set("orders", dashboard="sales", value=1)
        with pytest.raises(ValueError, match="dashboard"):
            await board.set("orders", label="Orders", value=1)
        for bad in (math.nan, math.inf, [1], True):
            with pytest.raises(ValueError, match="value"):
                await board.set("o", dashboard="s", label="O", value=bad)
        with pytest.raises(ValueError, match="status"):
            await board.set("o", dashboard="s", label="O", status="red")

    async def test_changes_only_what_a_later_set_gives(self, server, clock, timers):
        board = Board(server, clock=clock, throttle=0, otel=None, max_series=3)
        _, ops, _ = await connect(server, "u1", room="dashboard:ops")
        _, team, _ = await connect(server, "u2", room="team:1")
        await board.set(
            "latency", rooms=["dashboard:ops", "team:1"], label="Latency", value=40, unit="ms", position=2
        )
        clock.now += 1
        for value in (50, 60, 70):
            await board.set("latency", value=value)
        tile = await board.set("latency", status="warn", previous=45, description="p95")
        assert tile["attributes"] == {
            "label": "Latency",
            "value": 70,
            "unit": "ms",
            "description": "p95",
            "previous": 45,
            "series": [50, 60, 70],
            "status": "warn",
            "position": 2,
            "updatedAt": "2026-12-11T09:00:01.000Z",
        }
        assert len(seen(ops)) == 5
        assert len(seen(team)) == 5
        assert (await board.set("latency", status=None))["attributes"]["status"] is None

    async def test_keeps_a_text_value_out_of_the_series(self, board):
        door = await board.set("door", dashboard="ops", label="Door", value="Open")
        assert (door["attributes"]["value"], door["attributes"]["series"]) == ("Open", [])
        assert (await board.set("door", value=3, sample=False))["attributes"]["series"] == []


class TestIncrement:
    async def test_adds_to_the_number_of_a_tile(self, server, board):
        _, wire, _ = await connect(server, "u1", room="dashboard:sales")
        await board.set("orders", dashboard="sales", label="Orders", value=10)
        assert (await board.increment("orders"))["attributes"]["value"] == 11
        assert (await board.increment("orders", -5))["attributes"]["value"] == 6
        assert values(wire) == [10, 11, 6]
        assert await board.increment("none") is None
        await board.set("door", dashboard="ops", label="Door", value="Open")
        with pytest.raises(ValueError, match="number"):
            await board.increment("door")


class TestThrottle:
    async def test_sends_one_message_for_many_changes_with_the_last_value(self, server, clock, timers):
        board = Board(
            server, clock=clock, throttle=1, otel=None, timer=lambda wait, run: timers.append((wait, run))
        )
        _, wire, _ = await connect(server, "u1", room="dashboard:sales")
        await board.set("orders", dashboard="sales", label="Orders", value=1)
        await board.set("orders", value=2)
        await board.set("orders", value=3)
        assert values(wire) == [1]
        assert (await board.get("orders"))["attributes"]["value"] == 3
        assert [wait for wait, _ in timers] == [1]
        clock.now += 1
        await timers.pop(0)[1]()
        assert values(wire) == [3]
        clock.now += 5
        await board.set("orders", value=4)
        assert values(wire) == [4]

    async def test_sends_the_changes_that_wait_on_flush_and_none_after_stop(self, server, clock, timers):
        board = Board(
            server, clock=clock, throttle=1, otel=None, timer=lambda wait, run: timers.append((wait, run))
        )
        _, wire, _ = await connect(server, "u1", room="dashboard:sales")
        await board.set("orders", dashboard="sales", label="Orders", value=1)
        await board.set("orders", value=2)
        await board.flush()
        assert values(wire) == [1, 2]
        await timers.pop(0)[1]()
        await board.set("orders", value=3)
        board.stop()
        await timers.pop(0)[1]()
        assert values(wire) == []

    async def test_has_a_timer_of_the_event_loop_by_default(self, server):
        import asyncio

        board = Board(server, throttle=0.02, otel=None)
        _, wire, _ = await connect(server, "u1", room="dashboard:sales")
        await board.set("orders", dashboard="sales", label="Orders", value=1)
        await board.set("orders", value=2)
        assert values(wire) == [1]
        for _ in range(100):
            await asyncio.sleep(0.01)
            if wire.frames:
                break
        assert values(wire) == [2]


class TestSnapshot:
    async def test_gives_the_tiles_of_a_room_to_a_member_that_joins_later(self, server, board):
        await board.set("b", dashboard="sales", label="B", value=1, position=2)
        await board.set("a", dashboard="sales", label="A", value=1, position=1)
        await board.set("c", dashboard="ops", label="C", value=1)
        _, wire, _ = await connect(server, "u1", room="dashboard:sales")
        assert [op["document"]["data"]["id"] for op in seen(wire)] == ["a", "b"]
        assert [tile["id"] for tile in await board.list("dashboard:ops")] == ["c"]


class TestRemove:
    async def test_removes_a_tile_from_its_rooms(self, server, board):
        await board.set("orders", rooms=["dashboard:sales", "team:1"], label="Orders", value=1)
        _, wire, _ = await connect(server, "u1", room="team:1")
        seen(wire)
        assert await board.remove("orders") is True
        assert [(op["op"], op["ref"]) for op in seen(wire)] == [("delete", {"type": "tile", "id": "orders"})]
        assert await board.list("dashboard:sales") == []
        assert await board.remove("orders") is False


class TestStore:
    async def test_shares_the_tiles_of_a_store_between_two_boards(self, server, clock):
        store = MemoryTileStore()
        first = Board(server, store=store, throttle=0, otel=None)
        second = Board(server, store=store, throttle=0, otel=None)
        await first.set("orders", dashboard="sales", label="Orders", value=5)
        tile = await second.increment("orders", 2)
        assert (tile["attributes"]["label"], tile["attributes"]["series"]) == ("Orders", [5, 7])


class TestOpenTelemetry:
    async def test_records_each_number_as_a_gauge(self, server, clock):
        meter = Meter()
        board = Board(server, clock=clock, throttle=0, otel=meter)
        await board.set("orders", dashboard="sales", label="Orders today", value=120)
        await board.set("orders", value=121)
        await board.set("door", dashboard="ops", label="Door", value="Open")
        assert meter.calls == [
            ("meter", "dovetail"),
            ("gauge", "dovetail.tile.value", "The value of a dashboard tile"),
            ("set", 120, {"dovetail.tile.id": "orders"}),
            ("set", 121, {"dovetail.tile.id": "orders"}),
        ]

    async def test_works_with_the_default_api(self, server):
        board = Board(server, throttle=0)
        assert (await board.set("orders", dashboard="sales", label="Orders", value=1))["id"] == "orders"
