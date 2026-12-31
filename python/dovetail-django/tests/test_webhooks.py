import asyncio
import base64
import json
import time

import pytest
from asgiref.sync import sync_to_async
from django.core.management import call_command
from dovetail_sync.webhooks import MemoryWebhookStore, Webhooks, sign

import dovetail_django
from dovetail_django import webhooks
from dovetail_django.asgi import application
from dovetail_django.models import WebhookDelivery
from tests.conftest import connect

SECRET = "whsec_" + base64.b64encode(b"a secret of the tests").decode()
SENT = []
GOT = []
ANSWERS = [200]


@sync_to_async
def run(work):
    return work()


async def http(url, headers, body, timeout):
    SENT.append((url, headers, body))
    return ANSWERS.pop(0) if len(ANSWERS) > 1 else ANSWERS[0]


def paid(webhook):
    # A sync handler runs in a thread, so it can use the ORM.
    GOT.append((webhook["id"], webhook["event"], WebhookDelivery.objects.count()))


def endpoint(name):
    return {"url": f"https://{name}.example.com/in", "secret": SECRET} if name == "acme" else None


def options(**more):
    return {
        "HTTP": http,
        "SCHEDULER": None,
        "ENDPOINTS": {"crm": {"URL": "https://crm.example.com/hooks?key=1", "SECRET": SECRET}},
        "SOURCES": {
            "billing": {"VERIFY": "standard", "SECRET": SECRET, "HANDLE": "tests.test_webhooks.paid"}
        },
        **more,
    }


@pytest.fixture(autouse=True)
def signed_in(configure):
    configure(AUTHENTICATE=lambda token: {"id": token}, AUTHORIZE=lambda *args: True, WEBHOOKS=options())
    yield
    WebhookDelivery.objects.all().delete()
    SENT.clear()
    GOT.clear()
    ANSWERS[:] = [200]


async def post(app, path, body, headers=None):
    """A whole request to a webhook route. Gives the status and the JSON body."""
    sent = []
    pairs = [(key.encode(), value.encode()) for key, value in (headers or {}).items()]
    scope = {"type": "http", "method": "POST", "path": path, "headers": pairs, "query_string": b""}

    async def receive():
        return {"type": "http.request", "body": body, "more_body": False}

    async def send(event):
        sent.append(event)

    await app(scope, receive, send)
    return sent[0]["status"], json.loads(sent[1]["body"])


def signed(id, body):
    at = int(time.time())
    return {
        "webhook-id": id,
        "webhook-timestamp": str(at),
        "webhook-signature": sign(secret=SECRET, id=id, timestamp=at, body=body),
    }


def states(wire):
    found = [
        op["document"]["data"]["attributes"]["state"]
        for frame in wire.frames
        if frame["type"] == "feed"
        for op in frame["ops"]
    ]
    wire.frames.clear()
    return found


class TestOutbox:
    async def test_has_one_hub_for_the_process_with_the_deliveries_in_the_database(self):
        assert webhooks.hub() is webhooks.hub()
        delivery = await webhooks.asend("crm", event="invoice.paid", payload={"id": 7})
        row = await WebhookDelivery.objects.aget(uid=delivery["id"])
        assert (row.direction, row.state, json.loads(row.body)["data"]) == ("out", "pending", {"id": 7})
        other = Webhooks(dovetail_django.server(), store=webhooks.ModelWebhookStore())
        assert await other.get(delivery["id"]) == delivery
        other.stop()

    async def test_sends_the_deliveries_that_are_due(self):
        wire = (await connect(dovetail_django.server(), token="u1", room="webhooks"))[1]
        delivery = await webhooks.asend("crm", event="invoice.paid", payload={"id": 7})
        assert SENT == []
        assert await webhooks.arun_due() == 1
        assert SENT[0][0] == "https://crm.example.com/hooks?key=1"
        assert SENT[0][1]["webhook-id"] == delivery["id"]
        after = (await webhooks.aget(delivery["id"]))["attributes"]
        assert (after["state"], after["url"], after["status"]) == (
            "delivered",
            "https://crm.example.com/hooks",
            200,
        )
        assert states(wire) == ["pending", "delivered"]
        assert await webhooks.arun_due() == 0

    async def test_sends_a_delivery_once_when_two_workers_see_that_it_is_due(self):
        both_looked = asyncio.Barrier(2)

        def worker():
            # Two hubs are as two processes: they share the table, and not the locks.
            store = webhooks.ModelWebhookStore()
            due = store.due

            async def look(now):
                ids = await due(now)
                await both_looked.wait()
                return ids

            store.due = look
            hub = Webhooks(dovetail_django.server(), store=store, http=http, scheduler=lambda id, at: None)
            hub.endpoint("crm", url="https://crm.example.com/hooks", secret=SECRET)
            return hub

        await webhooks.asend("crm", event="invoice.paid", payload={"id": 7}, id="d1")
        one, two = worker(), worker()
        counts = await asyncio.gather(one.run_due(), two.run_due())
        one.stop()
        two.stop()
        assert [headers["webhook-id"] for _, headers, _ in SENT] == ["d1"]
        assert sorted(counts) == [0, 1]
        assert (await webhooks.aget("d1"))["attributes"]["attempts"] == 1

    async def test_sends_again_a_delivery_whose_worker_stopped_in_the_attempt(self):
        store = webhooks.ModelWebhookStore()
        now = time.time()
        await webhooks.asend("crm", event="e", payload={}, id="d1")
        assert await store.claim("d1", now, now + 60) is True
        assert await store.claim("d1", now, now + 60) is False
        assert await webhooks.arun_due() == 0
        assert await store.due(now + 59) == []
        assert await store.due(now + 60) == ["d1"]

    async def test_keeps_the_time_of_the_next_attempt_in_the_database(self):
        ANSWERS[:] = [503, 200]
        delivery = await webhooks.asend("crm", event="e", payload={})
        await webhooks.arun_due()
        row = await WebhookDelivery.objects.aget(uid=delivery["id"])
        assert (row.state, row.next_attempt_at is not None) == ("retrying", True)
        assert await webhooks.arun_due() == 0
        assert (await webhooks.aretry(delivery["id"]))["attributes"]["state"] == "delivered"
        assert (await WebhookDelivery.objects.aget(uid=delivery["id"])).expires_at is not None

    async def test_gives_the_deliveries_of_a_room_to_a_member_that_joins_later(self):
        await webhooks.asend("crm", event="one", payload={}, id="d1")
        await webhooks.asend("crm", event="two", payload={}, id="d2", rooms="other")
        await webhooks.arun_due()
        wire = (await connect(dovetail_django.server(), token="u1", room="webhooks"))[1]
        assert states(wire) == ["delivered"]
        await WebhookDelivery.objects.aupdate(expires_at="2020-01-01T00:00:00Z")
        later = (await connect(dovetail_django.server(), token="u1", room="webhooks"))[1]
        assert states(later) == []
        assert await run(lambda: webhooks.sweep()) == 2

    async def test_works_from_sync_code_and_refuses_it_in_async_code(self):
        delivery = await run(lambda: webhooks.send("crm", event="e", payload={}))
        assert await run(lambda: webhooks.run_due()) == 1
        assert (await run(lambda: webhooks.get(delivery["id"])))["attributes"]["state"] == "delivered"
        assert (await run(lambda: webhooks.retry(delivery["id"])))["attributes"]["attempts"] == 2
        with pytest.raises(RuntimeError, match="asend"):
            webhooks.send("crm", event="e", payload={})

    async def test_finds_an_endpoint_with_a_function_of_the_settings(self, configure):
        configure(
            WEBHOOKS=options(ENDPOINT="tests.test_webhooks.endpoint", BACKOFF=[], STORE=MemoryWebhookStore)
        )
        await webhooks.asend("acme", event="e", payload={}, id="d1")
        await webhooks.asend("none", event="e", payload={}, id="d2")
        await webhooks.arun_due()
        assert SENT[0][0] == "https://acme.example.com/in"
        assert (await webhooks.aget("d2"))["attributes"]["error"] == "There is no endpoint with this name"
        assert await WebhookDelivery.objects.acount() == 0

    async def test_sends_from_the_command_of_the_worker(self):
        await webhooks.asend("crm", event="e", payload={}, id="d1")
        await run(lambda: call_command("dovetail_webhooks", once=True, verbosity=0))
        assert (await webhooks.aget("d1"))["attributes"]["state"] == "delivered"


class TestInbox:
    async def test_takes_a_webhook_of_a_source_of_the_settings_only_once(self):
        app = application()
        body = '{"type":"invoice.paid","data":{"id":7}}'
        headers = signed("evt_1", body)
        answer = await post(app, "/dovetail/webhooks/billing", body.encode(), headers)
        assert answer == (200, {"meta": {"duplicate": False}})
        again = await post(app, "/dovetail/webhooks/billing", body.encode(), headers)
        assert again == (200, {"meta": {"duplicate": True}})
        assert GOT == [("evt_1", "invoice.paid", 1)]
        row = await WebhookDelivery.objects.aget(uid="billing:evt_1")
        assert (row.direction, row.state) == ("in", "delivered")
        assert (await post(app, "/dovetail/webhooks/billing", b"{}", headers))[0] == 401

    async def test_lets_a_user_of_the_rule_ask_for_one_more_attempt(self, configure):
        configure(
            AUTHENTICATE=lambda token: {"id": token},
            AUTHORIZE=lambda *args: True,
            WEBHOOKS=options(MANAGE=lambda user, delivery: user["id"] == "admin", BACKOFF=[]),
        )
        ANSWERS[:] = [500, 200]
        await webhooks.asend("crm", event="e", payload={}, id="d1")
        await webhooks.arun_due()
        app = application()
        ask = json.dumps({"action": "retry", "id": "d1"}).encode()
        assert (await post(app, "/dovetail/webhooks", ask, {"authorization": "Bearer u1"}))[0] == 403
        status, answer = await post(app, "/dovetail/webhooks", ask, {"authorization": "Bearer admin"})
        assert (status, answer["data"]["attributes"]["state"]) == (200, "delivered")

    async def test_refuses_a_source_with_no_known_signature(self, configure):
        from django.core.exceptions import ImproperlyConfigured

        configure(WEBHOOKS={"SOURCES": {"x": {"VERIFY": "unknown", "SECRET": "s", "HANDLE": paid}}})
        with pytest.raises(ImproperlyConfigured, match="VERIFY"):
            webhooks.hub()


class TestScheduler:
    async def test_plans_an_attempt_in_the_loop_of_the_connections(self, configure):
        configure(AUTHORIZE=lambda *args: True, WEBHOOKS=options(SCHEDULER="loop"))
        application()
        await webhooks.asend("crm", event="e", payload={}, id="d1")
        await webhooks.hub().idle()
        assert (await webhooks.aget("d1"))["attributes"]["state"] == "delivered"

    async def test_calls_a_scheduler_of_the_app(self, configure):
        planned = []
        configure(AUTHORIZE=lambda *args: True, WEBHOOKS=options(SCHEDULER=lambda id, at: planned.append(id)))
        await webhooks.asend("crm", event="e", payload={}, id="d1")
        assert planned == ["d1"]
