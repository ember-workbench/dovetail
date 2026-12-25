"""The relay: a FastAPI app that holds the connections, with the rules in another app."""

import json

import httpx2
import pytest
from dovetail_sync.relay import sign_token
from fastapi.testclient import TestClient

from dovetail_fastapi.relay import create_relay

SECRET = "s3cret"
NOTE = {"data": {"type": "note", "id": "1", "attributes": {"title": "One"}}}
BEARER = {"Authorization": f"Bearer {SECRET}"}


class Upstream:
    """The app behind the relay, as a mock transport. It keeps each call."""

    def __init__(self):
        self.calls = []
        self.allow = True
        self.status = 200
        self.result = {"ok": True}

    def __call__(self, request):
        body = json.loads(request.content)
        self.calls.append((request.url.path, request.headers.get("authorization"), body))
        if self.status != 200:
            # An answer that would allow all, so only the status refuses it.
            return httpx2.Response(self.status, json={"ok": True, "allow": True})
        answers = {
            "/hooks/authenticate": {
                "user": None if body.get("token") == "bad" else {"id": body.get("token")}
            },
            "/hooks/authorize": {"allow": self.allow},
            "/hooks/write": self.result,
        }
        return httpx2.Response(200, json=answers[request.url.path])

    def paths(self):
        return [path for path, _, _ in self.calls]


@pytest.fixture
def upstream():
    return Upstream()


def relay(upstream, **options):
    client = httpx2.AsyncClient(transport=httpx2.MockTransport(upstream))
    return create_relay(upstream="http://app.test/hooks/", secret=SECRET, client=client, **options)


def hello(socket, token):
    socket.send_json({"type": "hello", "versions": [1], "token": token})
    return socket.receive_json()


def join(socket, room="note:1"):
    socket.send_json({"type": "join", "id": "j", "room": room})
    return socket.receive_json()


def test_a_signed_token_connects_with_no_call_to_the_app(upstream):
    with TestClient(relay(upstream)) as client, client.websocket_connect("/dovetail/ws") as socket:
        assert hello(socket, sign_token({"id": "7"}, SECRET))["type"] == "welcome"
    assert upstream.calls == []


def test_a_token_that_is_not_signed_does_not_connect(upstream):
    with TestClient(relay(upstream)) as client, client.websocket_connect("/dovetail/ws") as socket:
        assert hello(socket, "7")["type"] == "error"


def test_the_app_can_check_the_token(upstream):
    app = relay(upstream, authenticate="upstream")
    with TestClient(app) as client:
        with client.websocket_connect("/dovetail/ws") as socket:
            assert hello(socket, "ana")["type"] == "welcome"
        with client.websocket_connect("/dovetail/ws") as socket:
            assert hello(socket, "bad")["type"] == "error"
    assert upstream.calls[0] == ("/hooks/authenticate", f"Bearer {SECRET}", {"token": "ana"})


def test_the_app_allows_a_join(upstream):
    with TestClient(relay(upstream)) as client, client.websocket_connect("/dovetail/ws") as socket:
        hello(socket, sign_token({"id": "7", "name": "Ana"}, SECRET))
        assert join(socket)["type"] == "ack"
    body = {"user": {"id": "7", "name": "Ana"}, "room": "note:1", "action": "join"}
    assert upstream.calls == [("/hooks/authorize", f"Bearer {SECRET}", body)]


def test_the_app_refuses_a_join(upstream):
    upstream.allow = False
    with TestClient(relay(upstream)) as client, client.websocket_connect("/dovetail/ws") as socket:
        hello(socket, sign_token({"id": "7"}, SECRET))
        assert join(socket)["code"] == "forbidden"


def test_an_answer_is_kept_for_a_short_time(upstream):
    with TestClient(relay(upstream)) as client, client.websocket_connect("/dovetail/ws") as socket:
        hello(socket, sign_token({"id": "7"}, SECRET))
        join(socket)
        socket.send_json({"type": "leave", "id": "l", "room": "note:1"})
        socket.receive_json()
        join(socket)
    assert upstream.paths() == ["/hooks/authorize"]


def test_no_answer_is_kept_with_a_time_of_zero(upstream):
    app = relay(upstream, authorize_ttl=0)
    with TestClient(app) as client, client.websocket_connect("/dovetail/ws") as socket:
        hello(socket, sign_token({"id": "7"}, SECRET))
        join(socket)
        socket.send_json({"type": "leave", "id": "l", "room": "note:1"})
        socket.receive_json()
        join(socket)
    assert upstream.paths() == ["/hooks/authorize", "/hooks/authorize"]


def join_again(socket, room="note:1"):
    socket.send_json({"type": "leave", "id": "l", "room": room})
    socket.receive_json()
    return join(socket, room)


def test_an_answer_ends_after_its_time(upstream, monkeypatch):
    now = 100.0
    monkeypatch.setattr("dovetail_fastapi.relay.time.monotonic", lambda: now)
    with TestClient(relay(upstream)) as client, client.websocket_connect("/dovetail/ws") as socket:
        hello(socket, sign_token({"id": "7"}, SECRET))
        assert join(socket)["type"] == "ack"
        upstream.allow = False
        now = 129.9
        assert join_again(socket)["type"] == "ack"
        now = 130.0
        assert join_again(socket)["code"] == "forbidden"
    assert upstream.paths() == ["/hooks/authorize", "/hooks/authorize"]


def test_an_answer_is_for_one_user_one_room_and_one_action(upstream):
    with TestClient(relay(upstream)) as client:
        for user in ("7", "8"):
            with client.websocket_connect("/dovetail/ws") as socket:
                hello(socket, sign_token({"id": user}, SECRET))
                join(socket)
                join(socket, "note:2")
                op = {"op": "upsert", "document": NOTE}
                socket.send_json({"type": "write", "id": "w1", "room": "note:1", "op": op})
                socket.receive_json()
    asked = [
        (b["user"]["id"], b["room"], b["action"]) for p, _, b in upstream.calls if p.endswith("authorize")
    ]
    rooms = [("note:1", "join"), ("note:2", "join"), ("note:1", "write")]
    assert asked == [(user, *room) for user in ("7", "8") for room in rooms]


def test_the_relay_drops_the_answers_above_the_maximum(upstream, monkeypatch):
    monkeypatch.setattr("dovetail_fastapi.relay.MAX_GRANTS", 2)
    with TestClient(relay(upstream)) as client, client.websocket_connect("/dovetail/ws") as socket:
        hello(socket, sign_token({"id": "7"}, SECRET))
        for room in ("note:1", "note:2", "note:3"):
            join(socket, room)
        join_again(socket, "note:3")
        join_again(socket, "note:1")
    assert [body["room"] for _, _, body in upstream.calls] == ["note:1", "note:2", "note:3", "note:1"]


def test_only_true_allows(upstream):
    upstream.allow = "yes"
    with TestClient(relay(upstream)) as client, client.websocket_connect("/dovetail/ws") as socket:
        hello(socket, sign_token({"id": "7"}, SECRET))
        assert join(socket)["code"] == "forbidden"


def test_authenticate_can_be_a_hook(upstream):
    app = relay(upstream, authenticate=lambda token: {"id": token} if token == "ana" else None)
    with TestClient(app) as client:
        for token, answer in (("ana", "welcome"), ("bad", "error")):
            with client.websocket_connect("/dovetail/ws") as socket:
                assert hello(socket, token)["type"] == answer
    assert upstream.calls == []


def test_authenticate_must_be_a_known_name_or_a_hook(upstream):
    with pytest.raises(ValueError, match="authenticate is"):
        relay(upstream, authenticate="other")


def test_the_relay_closes_only_its_own_client(upstream, monkeypatch):
    made = []

    def make(**options):
        made.append((options, httpx2.MockTransport(upstream)))
        made.append(client(transport=made[0][1]))
        return made[1]

    client = httpx2.AsyncClient
    given = client(transport=httpx2.MockTransport(upstream))
    with TestClient(create_relay(upstream="http://app.test", secret=SECRET, client=given)):
        pass
    assert not given.is_closed
    monkeypatch.setattr(httpx2, "AsyncClient", make)
    with TestClient(create_relay(upstream="http://app.test", secret=SECRET, timeout=2)):
        assert not made[1].is_closed
    assert made[0][0] == {"timeout": 2}
    assert made[1].is_closed


def test_the_other_options_go_to_the_server_and_to_the_endpoints(upstream):
    app = relay(upstream, path="/live", endpoints={"limits": {"max_connections": 0}}, limits={"max_rooms": 0})
    assert app.state.server.limits["max_rooms"] == 0
    with TestClient(app) as client, client.websocket_connect("/live/ws") as socket:
        assert socket.receive()["code"] == 1013
    assert TestClient(app).get("/openapi.json").status_code == 404


def test_a_write_goes_to_the_app(upstream):
    upstream.result = {"ok": False, "status": 422, "errors": [{"title": "Invalid"}]}
    with TestClient(relay(upstream)) as client, client.websocket_connect("/dovetail/ws") as socket:
        hello(socket, sign_token({"id": "7"}, SECRET))
        join(socket)
        op = {"op": "upsert", "document": NOTE}
        socket.send_json({"type": "write", "id": "w1", "room": "note:1", "op": op})
        answer = socket.receive_json()
    assert (answer["type"], answer["status"]) == ("reject", 422)
    path, _, body = upstream.calls[-1]
    assert path == "/hooks/write"
    assert (body["user"], body["id"], body["room"], body["op"]) == ({"id": "7"}, "w1", "note:1", op)


def test_a_write_is_not_refused_when_the_app_is_down(upstream):
    """A reject removes the write from the queue of the client, so a failure is an error."""
    with TestClient(relay(upstream)) as client, client.websocket_connect("/dovetail/ws") as socket:
        hello(socket, sign_token({"id": "7"}, SECRET))
        join(socket)
        upstream.status = 503
        op = {"op": "upsert", "document": NOTE}
        socket.send_json({"type": "write", "id": "w1", "room": "note:1", "op": op})
        assert socket.receive_json()["type"] == "error"


def test_the_app_publishes_to_a_room(upstream):
    with TestClient(relay(upstream)) as client, client.websocket_connect("/dovetail/ws") as socket:
        hello(socket, sign_token({"id": "7"}, SECRET))
        join(socket)
        sent = client.post("/relay/publish", json={"room": "note:1", "document": NOTE}, headers=BEARER)
        assert sent.status_code == 200 and sent.json()["cursor"]
        feed = socket.receive_json()
        assert (feed["type"], feed["ops"][0]["document"]) == ("feed", NOTE)
        ref = {"type": "note", "id": "1"}
        assert (
            client.post("/relay/remove", json={"room": "note:1", "ref": ref}, headers=BEARER).status_code
            == 200
        )
        assert socket.receive_json()["ops"] == [{"op": "delete", "ref": ref}]


def test_the_app_notifies_a_user(upstream):
    with TestClient(relay(upstream)) as client, client.websocket_connect("/dovetail/ws") as socket:
        hello(socket, sign_token({"id": "7"}, SECRET))
        join(socket, "user:7")
        body = {
            "user": "7",
            "verb": "mentioned",
            "actor": {"type": "user", "id": "2"},
            "target": {"type": "note", "id": "1"},
        }
        sent = client.post("/relay/notify", json=body, headers=BEARER)
        assert sent.status_code == 200
        got = socket.receive_json()["ops"][0]["document"]["data"]
        assert got["attributes"]["verb"] == "mentioned"
        assert sent.json() == {"notification": got}
        extra = {"id": "n-1", "attributes": {"note": None, "count": 2}}
        assert client.post("/relay/notify", json={**body, **extra}, headers=BEARER).status_code == 200
        got = socket.receive_json()["ops"][0]["document"]["data"]
        assert (got["id"], got["attributes"]["note"], got["attributes"]["count"]) == ("n-1", None, 2)


@pytest.mark.parametrize("headers", [{}, {"Authorization": "Bearer bad"}, {"Authorization": SECRET}])
def test_a_send_route_needs_the_secret(upstream, headers):
    with TestClient(relay(upstream)) as client:
        for route in ("publish", "remove", "notify"):
            assert client.post(f"/relay/{route}", json={"room": "note:1"}, headers=headers).status_code == 401


def test_a_message_that_is_not_valid_gets_422(upstream):
    with TestClient(relay(upstream)) as client:
        assert client.post("/relay/publish", json={"room": "note:1"}, headers=BEARER).status_code == 422
        bad = {"room": "note:1", "document": {"data": {"id": "1"}}}
        assert client.post("/relay/publish", json=bad, headers=BEARER).status_code == 422


def test_the_health_route_answers(upstream):
    with TestClient(relay(upstream)) as client:
        assert client.get("/healthz").status_code == 200


def test_a_relay_needs_a_secret(upstream):
    with pytest.raises(ValueError):
        create_relay(upstream="http://app.test", secret="")


def test_the_relay_of_the_environment(monkeypatch):
    from dovetail_fastapi.relay import from_env

    monkeypatch.setenv("DOVETAIL_UPSTREAM", "http://app.test/hooks")
    monkeypatch.setenv("DOVETAIL_SECRET", SECRET)
    with TestClient(from_env()) as client:
        assert client.get("/healthz").json() == {"ok": True}
    monkeypatch.setenv("DOVETAIL_AUTHENTICATE", "other")
    with pytest.raises(ValueError, match="authenticate is"):
        from_env()
