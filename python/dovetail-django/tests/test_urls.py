"""The notification endpoints of ADR 0012, in `dovetail_django.urls`."""

from __future__ import annotations

import pytest
from django.test import Client

import dovetail_django

pytestmark = pytest.mark.django_db

ACTOR = {"type": "user", "id": "u9"}


def notify(user: str, verb: str) -> None:
    dovetail_django.notify(user, verb=verb, actor=ACTOR, target={"type": "note", "id": "1"})


@pytest.fixture
def client() -> Client:
    # A token in a header is not a cookie, so the endpoints need no CSRF token.
    return Client(enforce_csrf_checks=True)


def test_lists_the_notifications_of_the_user_of_the_token(client: Client) -> None:
    notify("u1", "commented")
    notify("u1", "liked")
    notify("u2", "other")
    response = client.get("/dovetail/notifications/", {"limit": "1"}, HTTP_AUTHORIZATION="Bearer u1")
    assert response.status_code == 200
    assert response["Content-Type"] == "application/vnd.api+json"
    body = response.json()
    assert [n["attributes"]["verb"] for n in body["data"]] == ["liked"]
    assert body["meta"]["unread"] == 2
    older = client.get("/dovetail/notifications/", {"before": body["meta"]["next"]}, HTTP_AUTHORIZATION="Bearer u1")
    assert [n["attributes"]["verb"] for n in older.json()["data"]] == ["commented"]


def test_marks_each_notification_as_read(client: Client) -> None:
    notify("u1", "commented")
    response = client.post("/dovetail/notifications/read-all", HTTP_AUTHORIZATION="Bearer u1")
    assert response.status_code == 200
    assert response.json() == {"meta": {"updated": 1}}
    page = client.get("/dovetail/notifications/", {"filter": "unread"}, HTTP_AUTHORIZATION="Bearer u1")
    assert page.json()["data"] == []


def test_refuses_a_request_with_no_user_and_a_wrong_method(client: Client) -> None:
    assert client.get("/dovetail/notifications/").status_code == 401
    assert client.get("/dovetail/notifications/", HTTP_AUTHORIZATION="Bearer bad").status_code == 401
    assert client.post("/dovetail/notifications/", HTTP_AUTHORIZATION="Bearer u1").status_code == 404
    bad = client.get("/dovetail/notifications/", {"filter": "nope"}, HTTP_AUTHORIZATION="Bearer u1")
    assert bad.status_code == 400


def test_serves_the_paths_of_the_inbox_client_with_no_redirect(client: Client) -> None:
    # The inbox of @dovetail-ts/notifications asks for `<url>/notifications?…`, with no slash.
    notify("u1", "commented")
    for url in ("/dovetail/notifications", "/dovetail/notifications/"):
        response = client.get(url, HTTP_AUTHORIZATION="Bearer u1")
        assert response.status_code == 200, url
        assert [n["attributes"]["verb"] for n in response.json()["data"]] == ["commented"]
