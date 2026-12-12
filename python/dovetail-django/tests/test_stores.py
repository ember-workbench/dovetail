"""The stores of a Django app: the notifications and the doc updates in the database, and the
store feed in the Django cache."""

from __future__ import annotations

from typing import Any

import pytest
from django.core.cache.backends.locmem import LocMemCache
from dovetail_sync.stores import TooLarge

from dovetail_django.feed_log import CacheFeedLog
from dovetail_django.models import Doc, DocUpdate, Notification
from dovetail_django.stores import ModelDocPersistence, ModelNotificationStore

pytestmark = pytest.mark.django_db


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


def ids(page: dict[str, Any]) -> list[str]:
    return [n["id"] for n in page["data"]]


class TestModelNotificationStore:
    def test_lists_the_newest_first_in_pages_for_one_user(self) -> None:
        store = ModelNotificationStore()
        for i in range(1, 6):
            store.add("u1", make(f"n{i}", f"2026-12-03T10:00:0{i}Z"))
        store.add("u2", make("other", "2026-12-03T10:00:09Z"))
        first = store.list("u1", limit=2)
        assert ids(first) == ["n5", "n4"]
        second = store.list("u1", limit=2, before=first["next"])
        assert ids(second) == ["n3", "n2"]
        assert store.list("u1", limit=2, before=second["next"])["next"] is None

    def test_gives_the_next_page_also_when_the_cursor_left_the_filter(self) -> None:
        store = ModelNotificationStore()
        for i in range(1, 5):
            store.add("u1", make(f"n{i}", f"2026-12-03T10:00:0{i}Z"))
        assert store.list("u1", filter="unread", limit=2)["next"] == "n3"
        store.update("u1", "n3", {"readAt": "2026-12-03T11:00:00Z"})
        assert ids(store.list("u1", filter="unread", limit=2, before="n3")) == ["n2", "n1"]

    def test_gives_an_empty_page_for_an_unknown_cursor(self) -> None:
        store = ModelNotificationStore()
        store.add("u1", make("n1", "2026-12-03T10:00:01Z"))
        assert store.list("u1", before="nothing") == {"data": [], "next": None}

    def test_changes_the_read_and_archived_times_filters_and_counts(self) -> None:
        store = ModelNotificationStore()
        for i in range(1, 4):
            store.add("u1", make(f"n{i}", f"2026-12-03T10:00:0{i}Z"))
        changed = store.update("u1", "n1", {"readAt": "2026-12-03T11:00:00Z", "verb": "x"})
        assert changed is not None
        assert changed["attributes"]["readAt"] == "2026-12-03T11:00:00Z"
        assert changed["attributes"]["verb"] == "v"
        store.update("u1", "n2", {"archivedAt": "2026-12-03T11:00:00Z"})
        assert ids(store.list("u1", filter="unread")) == ["n3"]
        assert ids(store.list("u1", filter="archived")) == ["n2"]
        assert store.unread_count("u1") == 1
        assert [n["id"] for n in store.mark_all_read("u1", "2026-12-03T12:00:00Z")] == ["n3"]
        assert store.unread_count("u1") == 0
        assert store.update("u2", "n1", {"readAt": None}) is None
        found = store.get("u1", "n1")
        assert found is not None and found["id"] == "n1"
        assert store.get("u2", "n1") is None

    def test_clamps_the_limit_and_refuses_an_unknown_filter(self) -> None:
        store = ModelNotificationStore()
        for i in range(1, 4):
            store.add("u1", make(f"n{i}", f"2026-12-03T10:00:0{i}Z"))
        assert ids(store.list("u1", limit=0)) == ["n3"]
        assert ids(store.list("u1", limit="x")) == ["n3"]
        with pytest.raises(ValueError, match="unknown filter"):
            store.list("u1", filter="nope")

    def test_counts_the_users_and_keeps_the_resource_whole(self) -> None:
        store = ModelNotificationStore()
        store.add("u1", make("n1", "2026-12-03T10:00:01Z"))
        store.add("u2", make("n2", "2026-12-03T10:00:02Z"))
        store.add("u2", make("n3", "2026-12-03T10:00:03Z"))
        assert store.users() == 2
        assert store.get("u1", "n1") == make("n1", "2026-12-03T10:00:01Z")
        row = Notification.objects.get(uid="n1")
        assert row.user_id == "u1"
        assert row.read_at is None and row.archived_at is None


class TestModelDocPersistence:
    def test_keeps_the_updates_of_each_document_in_order(self) -> None:
        store = ModelDocPersistence()
        store.append("note:1", "body", "AAE=")
        store.append("note:1", "body", "AAI=")
        store.append("note:1", "title", "AAM=")
        store.append("note:2", "body", "AAQ=")
        assert store.load("note:1", "body") == ["AAE=", "AAI="]
        assert store.load("note:1", "title") == ["AAM="]
        assert store.load("note:3", "body") == []
        assert Doc.objects.get(room="note:1", doc="body").size == 8

    def test_refuses_an_update_over_the_limit_of_the_document(self) -> None:
        store = ModelDocPersistence(max_doc_bytes=10)
        store.append("r", "d", "12345678")
        with pytest.raises(TooLarge, match="larger than 10 bytes"):
            store.append("r", "d", "123")
        with pytest.raises(TooLarge):
            store.append("r", "e", "12345678901")
        assert store.load("r", "d") == ["12345678"]
        assert store.load("r", "e") == []
        assert DocUpdate.objects.count() == 1
        assert Doc.objects.get(room="r", doc="d").size == 8


def cache() -> LocMemCache:
    made = LocMemCache("dovetail-tests", {})
    made.clear()
    return made


class TestCacheFeedLog:
    def test_gives_cursors_in_order_also_from_a_second_log_on_the_same_cache(self) -> None:
        shared = cache()
        one = CacheFeedLog(shared, clock=lambda: 0)
        two = CacheFeedLog(shared, clock=lambda: 0)
        assert one.cursor("r") == "c0"
        assert one.append("r", [{"op": "a"}]) == "c1"
        assert two.append("r", [{"op": "b"}, {"op": "c"}]) == "c3"
        assert one.cursor("r") == "c3"
        assert one.since("r", 1) == [(2, {"op": "b"}), (3, {"op": "c"})]

    def test_keeps_only_the_last_ops_of_the_history(self) -> None:
        log = CacheFeedLog(cache(), history=2, clock=lambda: 0)
        log.append("r", [{"op": "a"}, {"op": "b"}, {"op": "c"}])
        assert [seq for seq, _ in log.since("r", 1) or []] == [2, 3]
        assert log.since("r", 0) is None

    def test_starts_the_cursors_at_the_clock_and_gives_none_when_it_cannot_replay(self) -> None:
        shared = cache()
        log = CacheFeedLog(shared, history=2, clock=lambda: 0.005)
        assert log.since("n", 3) is None
        assert log.since("n", 0) == []
        assert log.append("n", [{"a": 1}, {"a": 2}, {"a": 3}]) == "c5003"
        assert log.cursor("n") == "c5003"
        assert log.since("n", 5001) == [(5002, {"a": 2}), (5003, {"a": 3})]
        assert log.since("n", 5000) is None
        assert log.since("n", 0) is None
        assert log.since("n", 9999) is None
        shared.delete(log.key("n", 5003))
        assert log.since("n", 5001) is None

    def test_starts_after_the_cursors_of_a_cleared_cache(self) -> None:
        shared = cache()
        CacheFeedLog(shared, clock=lambda: 0.005).append("n", [{}])
        shared.clear()
        log = CacheFeedLog(shared, clock=lambda: 0.006)
        assert log.append("n", [{}]) == "c6001"
        assert log.since("n", 5001) is None

    def test_starts_again_when_the_counter_expired_between_two_appends(self) -> None:
        shared = cache()
        log = CacheFeedLog(shared, clock=lambda: 0.005)
        assert log.append("n", [{}]) == "c5001"
        shared.delete(log.key("n", "seq"))
        shared.delete(log.key("n", "base"))
        later = CacheFeedLog(shared, clock=lambda: 0.007)
        assert later.append("n", [{}, {}]) == "c7002"

    def test_gives_the_cursor_for_no_ops_and_keys_that_memcached_takes(self) -> None:
        log = CacheFeedLog(cache(), clock=lambda: 0.005)
        assert log.append("n", []) == "c0"
        log.append("n", [{}])
        assert log.append("n", []) == "c5001"
        key = log.key("a room with spaces and ünïcode " + "x" * 300, "seq")
        assert len(key) < 250
        assert all(33 <= ord(ch) < 127 for ch in key)
