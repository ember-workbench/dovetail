"""The modules in the relay mode: each send of a module goes through the relay (ADR 0032, 0034)."""

import json
import logging
from unittest.mock import patch

import pytest
from django.test import Client
from dovetail_sync.relay import RelayClient, RelayError

import dovetail_django
from dovetail_django import ai, audit, comments, jobs, locks, support, tiles, webhooks
from dovetail_django.models import RecordComment, SupportConversation, SupportMessage, WebhookDelivery
from tests.app.models import Invoice

SECRET = "s3cret"
RELAY = {"URL": "http://relay.test:8000", "SECRET": SECRET}
NOTE = {"type": "note", "id": "1"}
ANA = {"id": "u1", "name": "Ana"}
SAM = {"id": "a1", "name": "Sam", "staff": True}
MODULES = {
    "SUPPORT": {"IS_AGENT": lambda user: user.get("staff") is True},
    "WEBHOOKS": {"ENDPOINTS": {"crm": {"URL": "https://crm.example.com/hooks", "SECRET": "whsec_c2VjcmV0"}}},
    "TILES": {"THROTTLE": 0},
}


@pytest.fixture(autouse=True)
def rows():
    yield
    for model in (RecordComment, SupportMessage, SupportConversation, WebhookDelivery):
        model.objects.all().delete()


@pytest.fixture
def sent(configure):
    """The sends that the relay gets: ``(route, body)``."""
    configure(RELAY=RELAY, AUTHORIZE=lambda *args: True, **MODULES)
    taken = []

    def post(self, route, body):
        json.dumps(body)
        taken.append((route, body))
        return {"notification": {"id": "n1"}} if route == "notify" else {"cursor": "c1"}

    with patch.object(RelayClient, "_post", post):
        yield taken


def routes(sent):
    """The route, the room (or the user) and the type of each send."""
    return [
        (
            route,
            body.get("room", body.get("user")),
            (body.get("ref") or body.get("target") or body["document"]["data"])["type"],
        )
        for route, body in sent
    ]


def test_a_job_goes_to_the_relay(sent):
    assert jobs.run(lambda job: 7, "export", rooms="team:1") == 7

    assert set(routes(sent)) == {("publish", "team:1", "job")}
    states = [body["document"]["data"]["attributes"]["state"] for _, body in sent]
    assert (states[0], states[-1]) == ("queued", "succeeded")


async def test_an_async_job_goes_to_the_relay(sent):
    await jobs.astart("export", rooms="team:1")

    assert routes(sent) == [("publish", "team:1", "job")]


def test_an_audit_event_goes_to_the_relay(sent):
    audit.record("approved", target=NOTE, actor=None)

    assert routes(sent) == [("publish", audit.room(NOTE), "audit-event")]


def test_a_lock_goes_to_the_relay(sent):
    locks.acquire(NOTE, ANA)
    locks.release(NOTE, ANA)

    assert routes(sent) == [
        ("publish", locks.room(NOTE), "record-lock"),
        ("remove", locks.room(NOTE), "record-lock"),
    ]


def test_a_comment_and_its_mention_go_to_the_relay(sent):
    comments.create(NOTE, ANA, "Is this paid?", mentions=["u2"])

    assert routes(sent) == [("publish", comments.room(NOTE), "comment"), ("notify", "u2", "note")]


def test_an_ai_response_goes_to_the_relay(sent):
    with ai.stream(rooms="chat:1") as response:
        response.append("Hello")

    assert set(routes(sent)) == {("publish", "chat:1", "ai-response")}
    last = sent[-1][1]["document"]["data"]["attributes"]
    assert (last["state"], last["text"]) == ("done", "Hello")


def test_a_webhook_delivery_goes_to_the_relay(sent):
    webhooks.send("crm", event="invoice.paid", payload={"id": 1}, rooms="team:1")

    assert routes(sent) == [("publish", "team:1", "webhook-delivery")]


def test_a_tile_goes_to_the_relay(sent):
    tiles.set("orders", dashboard="sales", label="Orders", value=1)
    tiles.remove("orders")

    assert routes(sent) == [("publish", tiles.room("sales"), "tile"), ("remove", tiles.room("sales"), "tile")]


def test_a_support_message_goes_to_the_relay(sent):
    support.start(ANA, "My export is empty")

    rooms = {(route, room) for route, room, _ in routes(sent)}
    assert ("publish", support.INBOX_ROOM) in rooms
    assert ("publish", "user:u1") in rooms


def test_a_module_sends_in_the_process_without_a_relay(configure):
    configure(AUTHORIZE=lambda *args: True)

    with patch.object(RelayClient, "_post") as post:
        jobs.start("export", rooms="team:1")

    post.assert_not_called()


@patch.object(RelayClient, "_post", side_effect=RelayError("down"))
def test_a_relay_that_is_down_does_not_stop_the_work_of_a_module(post, configure, caplog):
    """The module keeps its data in the store first, so a send that fails does not undo it."""
    configure(RELAY=RELAY, AUTHORIZE=lambda *args: True, **MODULES)

    with caplog.at_level(logging.ERROR, logger="dovetail_django"):
        assert jobs.run(lambda job: 7, "export", rooms="team:1") == 7
        made = comments.create(NOTE, ANA, "Is this paid?")

    assert [comment["id"] for comment in comments.list(NOTE)] == [made["id"]]
    assert "a module did not send through the relay" in caplog.text
    with pytest.raises(RelayError):
        dovetail_django.publish("n", {"data": None})


@patch.object(RelayClient, "_post", side_effect=RelayError("down"))
def test_a_relay_that_is_down_does_not_fail_an_audited_save(post, configure):
    configure(RELAY=RELAY)

    invoice = Invoice.objects.create()

    assert Invoice.objects.filter(pk=invoice.pk).exists()


def ask(user, room, action="join"):
    body = json.dumps({"user": user, "room": room, "action": action})
    answer = Client().post(
        "/dovetail-hooks/authorize",
        body,
        content_type="application/json",
        HTTP_AUTHORIZATION=f"Bearer {SECRET}",
    )
    return answer.json()["allow"]


@pytest.mark.parametrize("room", ["support-inbox", "support:c1"])
def test_the_authorize_route_keeps_the_support_rooms_for_the_agents(sent, room):
    """The relay has no room guard, so the hook route asks the guards before the hook of the host."""
    assert ask(SAM, room) is True
    assert ask(ANA, room) is False
    assert ask(None, room) is False
    assert ask(SAM, room, "write") is False
    assert ask(ANA, "team:1") is True
