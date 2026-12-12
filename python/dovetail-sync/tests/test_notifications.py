"""The port of ruby/dovetail/spec/dovetail/notifications_app_spec.rb."""

from __future__ import annotations

import json
from typing import Any

import pytest

from dovetail_sync.server import NotificationsApp, Server, handle_notifications

PAYLOAD: dict[str, Any] = {
    "verb": "commented",
    "actor": {"type": "user", "id": "u1"},
    "target": {"type": "note", "id": "7"},
}


@pytest.fixture
def server() -> Server:
    return Server(
        authenticate=lambda token: {"id": "u2"} if token == "secret-u2" else None,
        on_warning=lambda _m: None,
    )


async def call(
    app: NotificationsApp,
    method: str,
    path: str,
    query: str = "",
    token: str | None = "secret-u2",
    root_path: str = "",
) -> tuple[int, dict[bytes, bytes], str]:
    """Calls the ASGI app with one request, and gives the status, the headers and the body."""
    headers = [(b"authorization", f"Bearer {token}".encode())] if token is not None else []
    scope = {
        "type": "http",
        "method": method,
        "path": root_path + path,
        "root_path": root_path,
        "query_string": query.encode(),
        "headers": headers,
    }
    sent: list[dict[str, Any]] = []
    incoming = [{"type": "http.request", "body": b"", "more_body": False}]

    async def receive() -> dict[str, Any]:
        return incoming.pop(0)

    async def send(event: Any) -> None:
        sent.append(dict(event))

    await app(scope, receive, send)
    start, body = sent
    return start["status"], dict(start["headers"]), body["body"].decode("utf-8")


async def test_lists_pages_of_the_notifications_of_the_user_of_the_token(server: Server) -> None:
    app = NotificationsApp(server)
    for i in range(3):
        await server.notify("u2", **PAYLOAD, id=f"n{i}")
    await server.notify("u3", **PAYLOAD)
    status, headers, body = await call(app, "GET", "/", "limit=2")
    assert status == 200
    assert headers[b"content-type"] == b"application/vnd.api+json"
    assert headers[b"content-length"] == str(len(body.encode("utf-8"))).encode()
    page = json.loads(body)
    assert [n["id"] for n in page["data"]] == ["n2", "n1"]
    assert page["meta"] == {"next": "n1", "unread": 3}
    page = json.loads((await call(app, "GET", "", "limit=2&before=n1"))[2])
    assert [n["id"] for n in page["data"]] == ["n0"]


async def test_marks_all_as_read(server: Server) -> None:
    app = NotificationsApp(server)
    for _ in range(2):
        await server.notify("u2", **PAYLOAD)
    assert json.loads((await call(app, "POST", "/read-all"))[2]) == {"meta": {"updated": 2}}
    assert await server.notifications.unread_count("u2") == 0


async def test_answers_401_without_a_user_and_does_not_show_the_token(server: Server) -> None:
    app = NotificationsApp(server)
    status, _, body = await call(app, "GET", "/", token="leaked-token")
    assert status == 401
    assert "leaked-token" not in body
    assert (await call(app, "GET", "/", token=None))[0] == 401


async def test_answers_400_for_an_unknown_filter_and_404_for_an_unknown_path(server: Server) -> None:
    app = NotificationsApp(server)
    assert (await call(app, "GET", "/", "filter=nope"))[0] == 400
    assert (await call(app, "GET", "/nope"))[0] == 404
    assert (await call(app, "POST", "/"))[0] == 404


async def test_takes_a_function_that_gives_the_server_so_an_app_can_mount_it_before_the_server_starts(
    server: Server,
) -> None:
    lazy = NotificationsApp(lambda: server)
    assert (await call(lazy, "GET", "/"))[0] == 200


# The rules of the Python version.


async def test_serves_the_endpoints_with_no_web_framework(server: Server) -> None:
    await server.notify("u2", **PAYLOAD, id="n1")
    status, body = await handle_notifications(
        server, "GET", "", {"filter": "unread", "limit": "x"}, "Bearer secret-u2"
    )
    assert status == 200
    assert [n["id"] for n in body["data"]] == ["n1"]
    assert body["meta"] == {"next": None, "unread": 1}
    assert await handle_notifications(server, "GET", "", {}, None) == (
        401,
        {"errors": [{"status": "401", "title": "Unauthorized"}]},
    )
    assert await handle_notifications(server, "POST", "/read-all/", {}, "Bearer secret-u2") == (
        200,
        {"meta": {"updated": 1}},
    )


async def test_takes_the_path_under_the_root_path_of_a_mount(server: Server) -> None:
    app = NotificationsApp(server)
    assert (await call(app, "POST", "/read-all", root_path="/dovetail/notifications"))[0] == 200


async def test_answers_the_lifespan_events() -> None:
    app = NotificationsApp(Server())
    events = [{"type": "lifespan.startup"}, {"type": "lifespan.shutdown"}]
    sent: list[Any] = []

    async def receive() -> dict[str, Any]:
        return events.pop(0)

    async def send(event: Any) -> None:
        sent.append(event["type"])

    await app({"type": "lifespan"}, receive, send)
    assert sent == ["lifespan.startup.complete", "lifespan.shutdown.complete"]
