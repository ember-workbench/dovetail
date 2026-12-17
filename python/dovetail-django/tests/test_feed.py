from django.core.cache import caches

from dovetail_django.feed import CacheFeedLog


def op(id):
    return {"op": "upsert", "document": {"data": {"type": "note", "id": id}}}


def log(**options):
    options.setdefault("clock", lambda: 1000.0)
    return CacheFeedLog(caches["default"], **options)


BASE = 1_000_000_000


class TestCacheFeedLog:
    async def test_starts_the_cursors_of_a_room_at_the_clock(self):
        feed = log()
        assert await feed.cursor("n") == "c0"
        assert await feed.append("n", [op("1"), op("2")]) == f"c{BASE + 2}"
        assert await feed.cursor("n") == f"c{BASE + 2}"
        assert await feed.cursor("other") == "c0"

    async def test_gives_the_ops_after_a_cursor(self):
        feed = log()
        await feed.append("n", [op("1"), op("2")])
        await feed.append("n", [op("3")])
        assert await feed.since("n", BASE + 1) == [(BASE + 2, op("2")), (BASE + 3, op("3"))]
        assert await feed.since("n", BASE + 3) == []
        assert await feed.since("n", 0) == [(BASE + 1, op("1")), (BASE + 2, op("2")), (BASE + 3, op("3"))]
        assert await feed.since("empty", 0) == []

    async def test_gives_none_for_a_cursor_that_it_cannot_serve(self):
        feed = log(history=2)
        await feed.append("n", [op("1"), op("2"), op("3")])
        # After the newest cursor, before the first cursor, and older than the history.
        assert await feed.since("n", BASE + 4) is None
        assert await feed.since("n", BASE - 5) is None
        assert await feed.since("n", BASE) is None
        assert await feed.since("n", BASE + 1) == [(BASE + 2, op("2")), (BASE + 3, op("3"))]

    async def test_gives_none_when_an_entry_is_not_in_the_cache(self):
        feed = log()
        await feed.append("n", [op("1"), op("2")])
        caches["default"].delete(feed.key("n", BASE + 2))
        assert await feed.since("n", BASE) is None

    async def test_two_logs_on_one_cache_give_the_same_cursors(self):
        first, second = log(), log(clock=lambda: 2000.0)
        await first.append("n", [op("1")])
        assert await second.append("n", [op("2")]) == f"c{BASE + 2}"
        assert await first.since("n", BASE) == [(BASE + 1, op("1")), (BASE + 2, op("2"))]

    async def test_never_gives_an_old_cursor_after_a_clear_of_the_cache(self):
        feed = log()
        await feed.append("n", [op("1")])
        caches["default"].clear()
        later = log(clock=lambda: 2000.0)
        assert await later.since("n", BASE + 1) is None
        assert await later.append("n", [op("2")]) == "c2000000001"
        assert await later.since("n", BASE + 1) is None
        assert await later.since("n", 0) == [(2_000_000_001, op("2"))]

    def test_uses_the_cache_of_the_settings_by_default(self, configure):
        configure(CACHE="default")
        assert CacheFeedLog()._cache is caches["default"]
