"""The signed token, and the client that an app uses to send through a relay."""

import http.server
import json
import socket
import threading

import pytest

from dovetail_sync.relay import RelayClient, RelayError, _encode, _signature, sign_token, verify_token


def test_a_signed_token_gives_its_user():
    token = sign_token({"id": "7", "name": "Ana Lima"}, "s3cret")
    assert verify_token(token, "s3cret") == {"id": "7", "name": "Ana Lima"}


def test_a_token_of_another_secret_is_not_valid():
    assert verify_token(sign_token({"id": "7"}, "other"), "s3cret") is None


def test_a_changed_token_is_not_valid():
    payload, signature = sign_token({"id": "7"}, "s3cret").split(".")
    other = sign_token({"id": "8"}, "s3cret").split(".")[0]
    assert verify_token(f"{other}.{signature}", "s3cret") is None
    assert verify_token(payload, "s3cret") is None


def test_a_token_ends_after_its_time():
    token = sign_token({"id": "7"}, "s3cret", ttl=60, now=lambda: 1000)
    assert verify_token(token, "s3cret", now=lambda: 1059) == {"id": "7"}
    assert verify_token(token, "s3cret", now=lambda: 1061) is None


@pytest.mark.parametrize("token", ["", ".", "a.b", "é.é", "e30.e30", "a.b.c", "x" * 5000])
def test_text_that_is_not_a_token_is_not_valid(token):
    assert verify_token(token, "s3cret") is None


@pytest.mark.parametrize(
    "text",
    ["not json", "[1]", "{}", '{"exp":"9"}', '{"user":{"id":"7"}}', '{"exp":99999999999,"user":"7"}', "\xff"],
)
def test_a_signed_payload_that_is_not_the_claims_of_a_user_is_not_valid(text):
    payload = _encode(text.encode("latin-1"))
    assert verify_token(f"{payload}.{_signature(payload, 's3cret')}", "s3cret") is None


def test_a_user_needs_an_id():
    with pytest.raises(ValueError):
        sign_token({"name": "Ana"}, "s3cret")


def test_a_blank_secret_is_refused():
    with pytest.raises(ValueError):
        sign_token({"id": "7"}, "")
    assert verify_token(sign_token({"id": "7"}, "s"), "") is None


@pytest.fixture
def relay():
    """A HTTP server that keeps each request, and answers with ``relay.status``."""
    seen = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            seen.append((self.path, self.headers["Authorization"], body))
            self.send_response(server.status)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"cursor": "c1"}')

        def log_message(self, *args):
            pass

    server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    server.status = 200
    server.seen = seen
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield server
    server.shutdown()
    server.server_close()


def test_the_client_sends_each_message_with_the_secret(relay):
    client = RelayClient(f"http://127.0.0.1:{relay.server_port}/", "s3cret")
    document = {"data": {"type": "note", "id": "1", "attributes": {"title": "One"}}}
    assert client.publish("note:1", document) == {"cursor": "c1"}
    client.remove("note:1", {"type": "note", "id": "1"})
    client.notify(
        "7", verb="mentioned", actor={"type": "user", "id": "2"}, target={"type": "note", "id": "1"}
    )
    assert relay.seen == [
        ("/relay/publish", "Bearer s3cret", {"room": "note:1", "document": document}),
        ("/relay/remove", "Bearer s3cret", {"room": "note:1", "ref": {"type": "note", "id": "1"}}),
        (
            "/relay/notify",
            "Bearer s3cret",
            {
                "user": "7",
                "verb": "mentioned",
                "actor": {"type": "user", "id": "2"},
                "target": {"type": "note", "id": "1"},
            },
        ),
    ]


def test_the_client_raises_when_the_relay_refuses(relay):
    relay.status = 401
    with pytest.raises(RelayError):
        RelayClient(f"http://127.0.0.1:{relay.server_port}", "bad").publish("note:1", {"data": None})


def test_the_client_raises_when_the_answer_is_cut_or_is_not_http():
    for answer in (b"HTTP/1.1 200 OK\r\nContent-Length: 50\r\n\r\n{", b"not http\r\n\r\n"):
        with socket.create_server(("127.0.0.1", 0)) as server:

            def serve(server=server, answer=answer):
                connection, _ = server.accept()
                with connection:
                    connection.recv(65536)
                    connection.sendall(answer)

            thread = threading.Thread(target=serve, daemon=True)
            thread.start()
            with pytest.raises(RelayError):
                port = server.getsockname()[1]
                RelayClient(f"http://127.0.0.1:{port}", "s3cret", timeout=2).publish("n", {"data": None})
            thread.join(2)


def test_the_client_raises_when_the_relay_is_down():
    with pytest.raises(RelayError):
        RelayClient("http://127.0.0.1:1", "s3cret", timeout=1).publish("note:1", {"data": None})
