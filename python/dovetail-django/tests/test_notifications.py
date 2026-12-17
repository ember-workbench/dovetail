import pytest
from dovetail_sync.stores import MemoryNotificationStore

from dovetail_django.models import Notification
from dovetail_django.notifications import ModelNotificationStore


def resource(id, read=None, archived=None):
    attributes = {"verb": "commented", "readAt": read, "seenAt": None, "archivedAt": archived}
    return {"type": "notification", "id": id, "attributes": attributes}


AT = "2026-12-03T10:00:00.000Z"


@pytest.fixture
async def store():
    store = ModelNotificationStore()
    for index in range(5):
        await store.add("u1", resource(f"n{index}"))
    await store.add("u1", resource("read", read=AT))
    await store.add("u1", resource("archived", archived=AT))
    await store.add("u2", resource("other"))
    return store


class TestModelNotificationStore:
    async def test_gives_the_notification_of_a_user_and_not_of_another_user(self, store):
        assert await store.get("u1", "n0") == resource("n0")
        assert await store.get("u2", "n0") is None
        assert await store.get("u1", "none") is None

    async def test_lists_the_newest_first_with_a_filter(self, store):
        ids = lambda page: [n["id"] for n in page["data"]]  # noqa: E731
        assert ids(await store.list("u1")) == ["read", "n4", "n3", "n2", "n1", "n0"]
        assert ids(await store.list("u1", filter="unread")) == ["n4", "n3", "n2", "n1", "n0"]
        assert ids(await store.list("u1", filter="archived")) == ["archived"]
        assert ids(await store.list("u3")) == []

    async def test_gives_pages_as_the_memory_store(self, store):
        memory = MemoryNotificationStore()
        for row in [n async for n in Notification.objects.filter(user_id="u1").order_by("pk")]:
            memory.add("u1", row.payload)
        for options in (
            {"limit": 2},
            {"limit": 2, "before": "n4"},
            {"limit": 2, "before": "n1"},
            {"limit": 0},
            {"limit": 500},
            {"before": "none"},
            {"filter": "unread", "limit": 5},
            {"filter": "unread", "before": "read"},
        ):
            assert await store.list("u1", **options) == memory.list("u1", **options), options

    async def test_changes_only_the_three_times(self, store):
        changed = await store.update("u1", "n0", {"readAt": AT, "verb": "other"})
        assert changed["attributes"] == {
            "verb": "commented",
            "readAt": AT,
            "seenAt": None,
            "archivedAt": None,
        }
        assert await store.get("u1", "n0") == changed
        assert await store.update("u2", "n0", {"readAt": AT}) is None
        assert await store.unread_count("u1") == 4
        await store.update("u1", "n1", {"archivedAt": AT})
        assert await store.unread_count("u1") == 3
        await store.update("u1", "n1", {"archivedAt": None})
        assert await store.unread_count("u1") == 4

    async def test_marks_all_as_read_and_gives_the_ones_that_changed(self, store):
        changed = await store.mark_all_read("u1", AT)
        assert [n["id"] for n in changed] == ["n0", "n1", "n2", "n3", "n4"]
        assert all(n["attributes"]["readAt"] == AT for n in changed)
        assert await store.unread_count("u1") == 0
        assert await store.unread_count("u2") == 1
        assert await store.mark_all_read("u1", AT) == []

    async def test_refuses_a_filter_that_it_does_not_know(self, store):
        with pytest.raises(ValueError):
            await store.list("u1", filter="other")
