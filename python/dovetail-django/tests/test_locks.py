import json

import pytest
from asgiref.sync import sync_to_async
from django.core.cache import caches
from dovetail_sync.locks import Keeper, MemoryLockStore

import dovetail_django
from dovetail_django import locks
from dovetail_django.asgi import application
from tests.app.models import Invoice
from tests.conftest import connect

NOTE = {"type": "note", "id": "1"}
ANA = {"id": "u1", "name": "Ana"}
BEN = {"id": "u2", "name": "Ben"}


@sync_to_async
def run(work):
    return work()


@pytest.fixture(autouse=True)
def signed_in(configure):
    caches["default"].clear()
    configure(AUTHENTICATE=lambda token: {"id": token, "name": token.upper()}, AUTHORIZE=lambda *args: True)


def ops(wire):
    found = [op for frame in wire.frames if frame["type"] == "feed" for op in frame["ops"]]
    wire.frames.clear()
    return found


async def post(app, token, body):
    """A whole request to the lock route. Gives the status and the JSON body."""
    sent = []
    scope = {
        "type": "http",
        "method": "POST",
        "path": "/dovetail/locks",
        "headers": [(b"authorization", f"Bearer {token}".encode())],
        "query_string": b"",
    }

    async def receive():
        return {"type": "http.request", "body": json.dumps(body).encode(), "more_body": False}

    async def send(event):
        sent.append(event)

    await app(scope, receive, send)
    return sent[0]["status"], json.loads(sent[1]["body"])


class TestKeeper:
    async def test_has_one_keeper_for_the_process_with_the_locks_in_the_cache(self):
        assert locks.keeper() is locks.keeper()
        assert (await locks.aacquire(NOTE, ANA))["ok"] is True
        other = Keeper(dovetail_django.server(), store=locks.CacheLockStore())
        assert (await other.acquire(NOTE, BEN))["ok"] is False
        assert await other.held_by(NOTE, ANA) is True

    async def test_takes_its_options_from_the_settings(self, configure):
        store = MemoryLockStore()
        configure(LOCKS={"STORE": store, "TTL": 5, "TAKE_OVER": lambda user, lock: user["id"] == "u2"})
        lock = (await locks.aacquire(NOTE, ANA))["lock"]
        assert 4990 <= lock["attributes"]["ttl"] <= 5000
        assert store.get("note:1", 0) is not None
        assert await locks.keeper().can_take_over(NOTE, BEN) is True
        assert await locks.keeper().can_take_over(NOTE, ANA) is False

    async def test_sends_the_lock_to_the_lock_room_and_to_a_member_that_joins_later(self):
        _, wire = await connect(dovetail_django.server(), token="u9", room="lock:note:1")
        await locks.aacquire(NOTE, ANA)
        assert [op["document"]["data"]["id"] for op in ops(wire)] == ["note:1"]
        _, late = await connect(dovetail_django.server(), token="u9", room="lock:note:1")
        assert len(ops(late)) == 1
        assert await locks.arelease(NOTE, ANA) is True
        assert ops(wire) == [{"op": "delete", "ref": {"type": "record-lock", "id": "note:1"}}]


class TestModels:
    async def test_names_the_lock_of_a_model_by_its_type(self):
        invoice = await Invoice.objects.acreate(number="A1")
        lock = (await locks.aacquire(invoice, ANA))["lock"]
        assert lock["id"] == f"invoice:{invoice.pk}"
        assert await locks.aheld_by(invoice, ANA) is True
        assert (await locks.aget(invoice))["attributes"]["holderName"] == "Ana"

    async def test_raises_locked_for_a_write_of_a_user_that_does_not_have_the_lock(self):
        invoice = await Invoice.objects.acreate(number="A1")
        with pytest.raises(locks.Locked, match="no user has the lock"):
            await locks.arequire(invoice, ANA)
        await locks.aacquire(invoice, ANA)
        await locks.arequire(invoice, ANA)
        with pytest.raises(locks.Locked, match="Ana has the lock") as caught:
            await locks.arequire(invoice, BEN)
        assert caught.value.lock["relationships"]["holder"]["data"]["id"] == "u1"
        assert caught.value.as_json()["errors"][0]["status"] == "423"

    async def test_has_functions_for_sync_code(self):
        def work():
            invoice = Invoice.objects.create(number="A2")
            assert locks.acquire(invoice, ANA)["ok"] is True
            assert locks.acquire(invoice, BEN)["ok"] is False
            assert locks.held_by(invoice, ANA) is True
            locks.require(invoice, ANA)
            assert locks.take_over(invoice, BEN)["ok"] is True
            assert locks.get(invoice)["attributes"]["holderName"] == "Ben"
            assert locks.release(invoice, BEN) is True
            assert locks.get(invoice) is None

        await run(work)


class TestCacheLockStore:
    def lock(self, holder, start=1000.0):
        from dovetail_sync.locks import _timestamp

        return {
            "type": "record-lock",
            "id": "note:1",
            "attributes": {"acquiredAt": _timestamp(start), "expiresAt": _timestamp(start + 30)},
            "relationships": {"holder": {"data": {"type": "user", "id": holder}}},
        }

    async def test_gives_the_lock_to_the_first_user_and_keeps_the_start_of_a_renew(self):
        store = locks.CacheLockStore()

        def holder(lock):
            return lock["relationships"]["holder"]["data"]["id"]

        assert holder(await store.take(self.lock("u1"), 1000.0, False)) == "u1"
        assert holder(await store.take(self.lock("u2"), 1000.0, False)) == "u1"
        renewed = await store.take(self.lock("u1", 1010.0), 1010.0, False)
        assert renewed["attributes"]["acquiredAt"] == self.lock("u1")["attributes"]["acquiredAt"]
        assert renewed["attributes"]["expiresAt"] == self.lock("u1", 1010.0)["attributes"]["expiresAt"]
        assert holder(await store.take(self.lock("u2"), 1000.0, True)) == "u2"

    async def test_forgets_a_lock_when_its_time_ended_and_drops_the_lock_of_its_holder_only(self):
        store = locks.CacheLockStore()
        await store.take(self.lock("u1"), 1000.0, False)
        assert await store.drop("note:1", "u2", 1000.0) is False
        assert await store.get("note:1", 1031.0) is None
        taken = await store.take(self.lock("u2", 1031.0), 1031.0, False)
        assert taken["relationships"]["holder"]["data"]["id"] == "u2"
        assert await store.drop("note:1", "u2", 1031.0) is True
        assert await store.get("note:1", 1031.0) is None


class TestEndpoint:
    async def test_serves_the_locks_under_the_path_of_dovetail(self):
        app = application()
        status, body = await post(app, "u1", {"action": "acquire", "target": NOTE})
        assert status == 200
        assert body["data"]["attributes"]["holderName"] == "U1"
        status, body = await post(app, "u2", {"action": "acquire", "target": NOTE})
        assert status == 409
        assert body["meta"]["lock"]["relationships"]["holder"]["data"]["id"] == "u1"


async def test_the_endpoint_refuses_an_id_that_is_not_valid_utf_8():
    """JSON can have half of a character pair, and the name of a room cannot."""
    body = {"action": "acquire", "target": {"type": "note", "id": "\ud800"}}

    status, _ = await post(application(), "u1", body)

    assert status == 400
