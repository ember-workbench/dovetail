"""The relay mode: a relay holds the connections, and this project keeps the hooks (ADR 0032)."""

import json
from unittest.mock import patch

import pytest
from django.core.exceptions import ImproperlyConfigured
from django.test import Client
from dovetail_sync.relay import RelayClient, RelayError, verify_token

import dovetail_django
from dovetail_django import relay
from tests.app.models import Note, User

SECRET = "s3cret"
RELAY = {"URL": "http://relay.test:8000", "SECRET": SECRET}
BEARER = {"HTTP_AUTHORIZATION": f"Bearer {SECRET}"}


def post(route, body, **headers):
    return Client().post(
        f"/dovetail-hooks/{route}", json.dumps(body), content_type="application/json", **headers
    )


def authorize(user, room, action):
    return isinstance(user, dict) and room == f"note:{user['id']}" and action == "join"


def handle_write(write):
    if write["op"]["op"] == "delete":
        return {"ok": False, "status": 403, "errors": [{"title": "No"}]}
    return None


async def async_authorize(user, room, action):
    return room == "open"


@pytest.mark.parametrize("route", ["authenticate", "authorize", "write"])
@pytest.mark.parametrize(
    "headers", [{}, {"HTTP_AUTHORIZATION": "Bearer bad"}, {"HTTP_AUTHORIZATION": SECRET}]
)
def test_a_hook_route_needs_the_secret(configure, route, headers):
    configure(RELAY=RELAY, AUTHORIZE=authorize)

    assert post(route, {}, **headers).status_code == 401


@pytest.mark.parametrize("route", ["authenticate", "authorize", "write"])
def test_a_hook_route_refuses_each_request_without_the_relay_setting(configure, route):
    configure(AUTHORIZE=authorize)

    assert post(route, {}, HTTP_AUTHORIZATION="Bearer ").status_code == 401
    assert post(route, {}, HTTP_AUTHORIZATION="Bearer None").status_code == 401


def test_a_hook_route_takes_only_a_post(configure):
    configure(RELAY=RELAY, AUTHORIZE=authorize)

    assert Client().get("/dovetail-hooks/authorize", **BEARER).status_code == 405


def test_the_authorize_route_gives_the_answer_of_the_hook(configure):
    configure(RELAY=RELAY, AUTHORIZE=authorize)

    yes = post("authorize", {"user": {"id": "7"}, "room": "note:7", "action": "join"}, **BEARER)
    no = post("authorize", {"user": {"id": "7"}, "room": "note:8", "action": "join"}, **BEARER)

    assert (yes.status_code, yes.json()) == (200, {"allow": True})
    assert (no.status_code, no.json()) == (200, {"allow": False})


def test_only_true_allows(configure):
    configure(RELAY=RELAY, AUTHORIZE=lambda user, room, action: "yes")

    assert post("authorize", {"user": None, "room": "a", "action": "join"}, **BEARER).json() == {
        "allow": False
    }


def test_no_authorize_hook_refuses(configure):
    """The relay cannot see a missing hook, so this project refuses for it."""
    configure(RELAY=RELAY)

    assert post("authorize", {"user": None, "room": "a", "action": "join"}, **BEARER).json() == {
        "allow": False
    }


def test_an_async_hook_runs(configure):
    configure(RELAY=RELAY, AUTHORIZE=async_authorize)

    assert post("authorize", {"user": None, "room": "open", "action": "join"}, **BEARER).json() == {
        "allow": True
    }


def test_a_body_that_is_not_valid_gets_400(configure):
    configure(RELAY=RELAY, AUTHORIZE=authorize)

    assert (
        Client().post("/dovetail-hooks/authorize", "{", content_type="application/json", **BEARER).status_code
        == 400
    )
    assert post("authorize", ["a"], **BEARER).status_code == 400
    assert post("authorize", {"room": "a"}, **BEARER).status_code == 400


def test_the_write_route_gives_the_result_of_the_hook(configure):
    configure(RELAY=RELAY, HANDLE_WRITE=handle_write)
    write = {"user": {"id": "7"}, "session": "s", "id": "w1", "room": "note:7"}

    saved = post("write", {**write, "op": {"op": "upsert", "document": {"data": None}}}, **BEARER)
    refused = post("write", {**write, "op": {"op": "delete", "ref": {"type": "note", "id": "1"}}}, **BEARER)

    assert saved.json() == {"ok": True}
    assert (refused.json()["ok"], refused.json()["status"]) == (False, 403)


def test_no_write_hook_accepts_the_write(configure):
    configure(RELAY=RELAY)

    assert post("write", {"op": {"op": "delete"}}, **BEARER).json() == {"ok": True}


def test_the_authenticate_route_gives_the_user_as_json(configure):
    User.objects.create(name="ana")
    configure(RELAY=RELAY, AUTHENTICATE="tests.app.hooks.authenticate")

    known = post("authenticate", {"token": "ana"}, **BEARER)
    unknown = post("authenticate", {"token": "ben"}, **BEARER)

    assert known.json() == {"user": {"id": str(User.objects.get().pk)}}
    assert unknown.json() == {"user": None}


def test_a_token_carries_the_user_and_the_claims(configure):
    configure(RELAY=RELAY)
    user = User.objects.create(name="ana")

    token = relay.token_for(user, firm_id=3)

    assert verify_token(token, SECRET) == {"id": str(user.pk), "firm_id": 3}
    assert verify_token(relay.token_for({"id": "9", "name": "Ben"}), SECRET) == {"id": "9", "name": "Ben"}


def test_a_token_needs_the_relay_setting(configure):
    configure()

    with pytest.raises(ImproperlyConfigured):
        relay.token_for({"id": "9"})


@pytest.mark.parametrize(
    "setting", [{"URL": "http://relay.test"}, {"SECRET": SECRET}, {"URL": "", "SECRET": SECRET}]
)
def test_the_relay_setting_needs_an_address_and_a_secret(configure, setting):
    configure(RELAY=setting)

    with pytest.raises(ImproperlyConfigured):
        dovetail_django.publish("n", {"data": None})


@patch.object(RelayClient, "_post")
def test_each_send_goes_to_the_relay(post_to_relay, configure):
    configure(RELAY=RELAY)
    post_to_relay.side_effect = [{"cursor": "c1"}, {"cursor": "c2"}, {"notification": {"id": "n1"}}]
    document = {"data": {"type": "note", "id": "1"}}
    user = User.objects.create(name="ana")

    assert dovetail_django.publish("n", document) == "c1"
    assert dovetail_django.remove("n", {"type": "note", "id": "1"}) == "c2"
    assert dovetail_django.notify(
        user, verb="v", actor={"type": "user", "id": "2"}, target={"type": "note", "id": "1"}
    ) == {"id": "n1"}
    assert [call.args for call in post_to_relay.call_args_list] == [
        ("publish", {"room": "n", "document": document}),
        ("remove", {"room": "n", "ref": {"type": "note", "id": "1"}}),
        (
            "notify",
            {
                "user": str(user.pk),
                "verb": "v",
                "actor": {"type": "user", "id": "2"},
                "target": {"type": "note", "id": "1"},
            },
        ),
    ]


@patch.object(RelayClient, "_post", return_value={"cursor": "c1"})
async def test_an_async_send_goes_to_the_relay(post_to_relay, configure):
    configure(RELAY=RELAY)

    assert await dovetail_django.apublish("n", {"data": None}) == "c1"


@patch.object(RelayClient, "_post", return_value={"cursor": "c1"})
def test_a_model_broadcast_goes_to_the_relay(post_to_relay, configure):
    configure(RELAY=RELAY)

    note = Note.objects.create(title="One")

    route, body = post_to_relay.call_args.args
    assert (route, body["room"], body["document"]["data"]["id"]) == (
        "publish",
        f"note:{note.pk}",
        str(note.pk),
    )


@patch.object(RelayClient, "_post", side_effect=RelayError("down"))
def test_a_relay_that_is_down_does_not_fail_a_save(post_to_relay, configure):
    configure(RELAY=RELAY)

    note = Note.objects.create(title="One")

    assert Note.objects.filter(pk=note.pk).exists()
    with pytest.raises(RelayError):
        dovetail_django.publish("n", {"data": None})
