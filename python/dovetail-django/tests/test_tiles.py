import pytest
from asgiref.sync import sync_to_async
from dovetail_sync.tiles import MemoryTileStore

import dovetail_django
from dovetail_django import tiles
from tests.conftest import connect


@sync_to_async
def run(work):
    return work()


@pytest.fixture(autouse=True)
def signed_in(configure):
    configure(AUTHENTICATE=lambda token: {"id": token}, AUTHORIZE=lambda *args: True, TILES={"THROTTLE": 0})


async def member(room):
    return (await connect(dovetail_django.server(), token="u1", room=room))[1]


def seen(wire):
    found = [op for frame in wire.frames if frame["type"] == "feed" for op in frame["ops"]]
    wire.frames.clear()
    return found


def values(wire):
    return [op["document"]["data"]["attributes"]["value"] for op in seen(wire) if "document" in op]


class TestBoard:
    async def test_has_one_board_for_the_process_with_the_tiles_in_the_cache(self):
        assert tiles.board() is tiles.board()
        await tiles.aset("orders", dashboard="sales", label="Orders", value=5)
        tile, rooms = await tiles.CacheTileStore().load("orders")
        assert (tile["attributes"]["value"], rooms) == (5, ["dashboard:sales"])
        dovetail_django.reset()
        assert (await tiles.aincrement("orders"))["attributes"]["value"] == 6

    async def test_takes_its_options_from_the_settings(self, configure):
        store = MemoryTileStore()
        configure(TILES={"STORE": store, "THROTTLE": 60, "MAX_SERIES": 2})
        wire = await member("dashboard:sales")
        for value in (1, 2, 3):
            await tiles.aset("orders", dashboard="sales", label="Orders", value=value)
        assert store.load("orders")[0]["attributes"]["series"] == [2, 3]
        assert values(wire) == [1]
        await tiles.aflush()
        assert values(wire) == [3]


class TestLive:
    async def test_sends_each_change_to_the_members_of_the_dashboard(self):
        wire = await member("dashboard:sales")
        await tiles.aset("orders", dashboard="sales", label="Orders", value=5)
        await tiles.aincrement("orders", 2)
        assert values(wire) == [5, 7]
        assert await tiles.aremove("orders") is True
        assert [(op["op"], op["ref"]["id"]) for op in seen(wire)] == [("delete", "orders")]
        assert await tiles.aget("orders") is None

    async def test_gives_the_tiles_to_a_member_that_joins_later(self):
        await tiles.aset("b", dashboard="sales", label="B", value=2, position=2)
        await tiles.aset("a", dashboard="sales", label="A", value=1, position=1)
        await tiles.aset("gone", dashboard="sales", label="Gone", value=0)
        await tiles.aremove("gone")
        assert values(await member("dashboard:sales")) == [1, 2]
        assert [tile["id"] for tile in await tiles.alist("dashboard:sales")] == ["a", "b"]


class TestSync:
    async def test_has_functions_for_sync_code(self):
        def work():
            tiles.set("orders", dashboard="sales", label="Orders", value=5)
            tiles.increment("orders")
            found = (tiles.get("orders"), tiles.list("dashboard:sales"))
            tiles.flush()
            return (*found, tiles.remove("orders"))

        tile, listed, removed = await run(work)
        assert tile["attributes"]["value"] == 6
        assert [each["id"] for each in listed] == ["orders"]
        assert removed is True

    async def test_refuses_the_sync_functions_in_async_code(self):
        with pytest.raises(RuntimeError, match="sync code"):
            tiles.set("orders", dashboard="sales", label="Orders", value=5)

    async def test_sends_a_change_that_waits_from_sync_code(self, configure):
        import time

        configure(TILES={"THROTTLE": 0.05})
        wire = await member("dashboard:sales")

        def work():
            tiles.set("orders", dashboard="sales", label="Orders", value=1)
            tiles.set("orders", value=2)
            time.sleep(0.3)

        await run(work)
        assert values(wire) == [1, 2]
