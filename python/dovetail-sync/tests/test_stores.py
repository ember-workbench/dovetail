"""The store examples of ruby/dovetail/spec/dovetail/server_spec.rb, and the Python store rules."""

from __future__ import annotations

from typing import Any

import pytest

from dovetail_sync.stores import MemoryDocPersistence, MemoryFeedLog, MemoryNotificationStore, TooLarge


def note(title: str) -> dict[str, Any]:
    return {"op": "upsert", "document": {"data": {"type": "note", "id": "1", "attributes": {"title": title}}}}


def make(id: str, at: str) -> dict[str, Any]:
    return {
        "type": "notification",
        "id": id,
        "attributes": {"verb": "v", "createdAt": at, "readAt": None, "seenAt": None, "archivedAt": None},
        "relationships": {
            "actor": {"data": {"type": "user", "id": "u"}},
            "target": {"data": {"type": "note", "id": "1"}},
        },
    }


async def test_starts_the_cursors_of_a_room_after_each_cursor_of_an_earlier_process() -> None:
    before = MemoryFeedLog(clock=lambda: 0.005)
    assert await before.append("n", [{}, {}]) == "c5002"
    after = MemoryFeedLog(clock=lambda: 0.006)
    assert await after.append("n", [{}, {}, {}]) == "c6003"
    assert await after.since("n", 5002) is None
    entries = await after.since("n", 6001)
    assert entries is not None
    assert [seq for seq, _ in entries] == [6002, 6003]


async def test_limits_the_feed_history_in_bytes_and_does_not_keep_a_room_that_it_only_read() -> None:
    log = MemoryFeedLog(history_bytes=300, clock=lambda: 0)
    for _ in range(5):
        await log.append("n", [note("x" * 100)])
    assert await log.since("n", 0) is None
    entries = await log.since("n", 4)
    assert entries is not None
    assert [seq for seq, _ in entries] == [5]
    await log.cursor("other")
    await log.since("other", 0)
    assert await log.size() == 1


async def test_limits_the_feed_history_in_ops() -> None:
    log = MemoryFeedLog(history=2, clock=lambda: 0)
    assert await log.cursor("n") == "c0"
    for i in range(3):
        await log.append("n", [note(f"v{i}")])
    assert await log.cursor("n") == "c3"
    assert await log.since("n", 0) is None
    entries = await log.since("n", 1)
    assert entries is not None
    assert [seq for seq, _ in entries] == [2, 3]
    assert await log.since("n", 9) is None


async def test_a_new_room_replays_from_zero_and_the_clock_never_goes_back() -> None:
    now = [10.0]
    log = MemoryFeedLog(clock=lambda: now[0])
    assert await log.append("a", [{}]) == "c10000001"
    now[0] = 1.0
    # The clock went back, but the cursors of a new room still start above each old cursor.
    assert await log.append("b", [{}]) == "c10000002"
    assert await log.since("b", 0) == [(10000002, {})]


async def test_refuses_a_document_over_max_doc_bytes() -> None:
    docs = MemoryDocPersistence(max_doc_bytes=6)
    await docs.append("n", "d", "AAEC")
    with pytest.raises(TooLarge, match="larger than 6 bytes"):
        await docs.append("n", "d", "AAED")
    assert await docs.load("n", "d") == ["AAEC"]
    loaded = await docs.load("n", "d")
    loaded.append("changed")
    assert await docs.load("n", "d") == ["AAEC"]
    assert await docs.load("n", "other") == []


async def test_lists_the_newest_first_in_pages() -> None:
    store = MemoryNotificationStore()
    for i in range(1, 6):
        await store.add("u1", make(f"n{i}", f"2026-12-03T10:00:0{i}Z"))
    first = await store.list("u1", limit=2)
    assert [n["id"] for n in first["data"]] == ["n5", "n4"]
    second = await store.list("u1", limit=2, before=first["next"])
    assert [n["id"] for n in second["data"]] == ["n3", "n2"]
    last = await store.list("u1", limit=2, before=second["next"])
    assert last["next"] is None


async def test_gives_the_next_page_also_when_the_cursor_notification_left_the_filter() -> None:
    store = MemoryNotificationStore()
    for i in range(1, 5):
        await store.add("u1", make(f"n{i}", f"2026-12-03T10:00:0{i}Z"))
    assert (await store.list("u1", filter="unread", limit=2))["next"] == "n3"
    await store.update("u1", "n3", {"readAt": "2026-12-03T11:00:00Z"})
    page = await store.list("u1", filter="unread", limit=2, before="n3")
    assert [n["id"] for n in page["data"]] == ["n2", "n1"]
    assert await store.list("u1", before="nope") == {"data": [], "next": None}


async def test_filters_counts_the_unread_and_gives_copies() -> None:
    store = MemoryNotificationStore()
    await store.add("u1", make("n1", "2026-12-03T10:00:01Z"))
    await store.add("u1", make("n2", "2026-12-03T10:00:02Z"))
    await store.update("u1", "n2", {"archivedAt": "2026-12-03T11:00:00Z"})
    assert [n["id"] for n in (await store.list("u1", filter="all"))["data"]] == ["n1"]
    assert [n["id"] for n in (await store.list("u1", filter="archived"))["data"]] == ["n2"]
    assert await store.unread_count("u1") == 1
    got = await store.get("u1", "n1")
    assert got is not None
    got["attributes"]["verb"] = "changed"
    again = await store.get("u1", "n1")
    assert again is not None
    assert again["attributes"]["verb"] == "v"
    assert await store.update("u1", "nope", {"readAt": None}) is None


async def test_keeps_a_copy_of_an_added_notification_and_changes_only_the_three_times() -> None:
    store = MemoryNotificationStore()
    added = make("n1", "2026-12-03T10:00:01Z")
    await store.add("u1", added)
    added["attributes"]["verb"] = "changed"
    changed = await store.update("u1", "n1", {"readAt": "2026-12-03T11:00:00Z", "verb": "hacked"})
    assert changed is not None
    assert changed["attributes"]["verb"] == "v"
    assert changed["attributes"]["readAt"] == "2026-12-03T11:00:00Z"


async def test_marks_all_as_read_and_clamps_the_page_size() -> None:
    store = MemoryNotificationStore()
    for i in range(1, 4):
        await store.add("u1", make(f"n{i}", f"2026-12-03T10:00:0{i}Z"))
    await store.update("u1", "n1", {"archivedAt": "2026-12-03T11:00:00Z"})
    changed = await store.mark_all_read("u1", "2026-12-03T12:00:00Z")
    assert [n["id"] for n in changed] == ["n2", "n3"]
    assert await store.unread_count("u1") == 0
    assert len((await store.list("u1", limit=0))["data"]) == 1
    assert len((await store.list("u1", limit=500))["data"]) == 2
    with pytest.raises(KeyError):
        await store.list("u1", filter="nope")


async def test_a_read_does_not_add_a_user() -> None:
    store = MemoryNotificationStore()
    await store.list("nobody")
    await store.unread_count("nobody")
    await store.mark_all_read("nobody", "2026-12-03T10:00:00Z")
    await store.get("nobody", "n1")
    assert await store.users() == 0
    await store.add("u1", make("n1", "2026-12-03T10:00:01Z"))
    assert await store.users() == 1
