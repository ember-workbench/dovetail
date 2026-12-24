"""The ASGI app, driven with events in memory: no socket and no HTTP server."""

import asyncio
import json

import pytest

from dovetail_sync import asgi
from dovetail_sync.asgi import DovetailASGI
from dovetail_sync.server import Server

HELLO = json.dumps({"type": "hello", "versions": [1]})


class Client:
    """One ASGI call: the events that the app gets, and the events that it sends."""

    def __init__(self, app, scope):
        self.incoming = asyncio.Queue()
        self.outgoing = asyncio.Queue()
        self.task = asyncio.ensure_future(app(scope, self.incoming.get, self.outgoing.put))

    def give(self, event):
        self.incoming.put_nowait(event)

    async def next(self):
        return await asyncio.wait_for(self.outgoing.get(), 2)

    async def done(self):
        await asyncio.wait_for(self.task, 2)


def http(method, path, headers=None, query=b""):
    pairs = [(key.lower().encode(), value.encode()) for key, value in (headers or {}).items()]
    return {"type": "http", "method": method, "path": path, "headers": pairs, "query_string": query}


async def request(app, method, path, body=b"", headers=None, query=b""):
    """A whole HTTP request. Gives the status and the JSON body."""
    client = Client(app, http(method, path, headers, query))
    client.give({"type": "http.request", "body": body, "more_body": False})
    start = await client.next()
    content = (await client.next())["body"]
    await client.done()
    return start["status"], json.loads(content) if content else None


async def socket(app, path="/ws"):
    client = Client(app, {"type": "websocket", "path": path, "headers": []})
    client.give({"type": "websocket.connect"})
    assert (await client.next())["type"] == "websocket.accept"
    return client


async def frame(client):
    event = await client.next()
    assert event["type"] == "websocket.send", event
    return json.loads(event["text"])


async def stream(app, headers=None):
    """An open event stream. Gives the client and its connection id."""
    client = Client(app, http("GET", "/sse", headers))
    start = await client.next()
    assert start["status"] == 200
    opened = (await client.next())["body"].decode()
    assert opened.startswith("event: open\ndata: ")
    return client, json.loads(opened.split("data: ")[1])["connection"], start


async def event(client):
    body = (await client.next())["body"].decode()
    assert body.startswith("data: ") and body.endswith("\n\n"), body
    return json.loads(body[6:])


def post(app, connection, text, headers=None):
    return request(app, "POST", "/sse", text.encode(), {"Dovetail-Connection": connection, **(headers or {})})


@pytest.fixture
def make():
    apps = []

    def build(server=None, **options):
        options.setdefault("socketio", False)
        app = DovetailASGI(server or Server(), **options)
        apps.append(app)
        return app

    yield build
    for app in apps:
        app.hub.stop()


class TestWebSocket:
    async def test_speaks_the_protocol_and_answers_a_frame_that_is_not_valid(self, make):
        client = await socket(make())
        client.give({"type": "websocket.receive", "text": HELLO})
        assert (await frame(client))["type"] == "welcome"
        client.give({"type": "websocket.receive", "text": '{"type":"join"}'})
        assert (await frame(client))["code"] == "invalid-message"
        client.give({"type": "websocket.disconnect", "code": 1000})
        await client.done()

    async def test_answers_a_binary_frame_with_an_error(self, make):
        client = await socket(make())
        client.give({"type": "websocket.receive", "bytes": b"\x01\x02"})
        assert (await frame(client))["code"] == "invalid-message"

    async def test_closes_with_the_code_of_the_server(self, make):
        client = await socket(make())
        client.give({"type": "websocket.receive", "text": json.dumps({"type": "hello", "versions": [99]})})
        assert (await frame(client))["code"] == "unsupported-version"
        assert await client.next() == {
            "type": "websocket.close",
            "code": 1002,
            "reason": "unsupported version",
        }

    async def test_ends_the_session_at_the_disconnect(self, make):
        ended = []
        app = make(Server(on_session_end=ended.append))
        client = await socket(app)
        client.give({"type": "websocket.receive", "text": HELLO})
        await frame(client)
        assert app.hub.size == 1
        client.give({"type": "websocket.disconnect", "code": 1001})
        await client.done()
        assert len(ended) == 1
        assert app.hub.size == 0
        assert app.server.connections == 0

    async def test_closes_with_1009_for_a_frame_over_max_message_bytes(self, make):
        client = await socket(make(Server(limits={"max_message_bytes": 1000})))
        client.give({"type": "websocket.receive", "text": "x" * 2000})
        assert await client.next() == {"type": "websocket.close", "code": 1009, "reason": "too large"}

    async def test_closes_a_new_socket_with_1013_over_max_connections(self, make):
        app = make(limits={"max_connections": 1})
        await socket(app)
        refused = await socket(app)
        assert await refused.next() == {
            "type": "websocket.close",
            "code": 1013,
            "reason": "too many connections",
        }
        await refused.done()

    async def test_closes_with_1008_when_the_client_sends_no_hello_in_time(self, make):
        client = await socket(make(limits={"hello_timeout_ms": 20}))
        assert await client.next() == {"type": "websocket.close", "code": 1008, "reason": "no hello"}

    async def test_keeps_a_connection_that_sent_hello_in_time(self, make):
        client = await socket(make(limits={"hello_timeout_ms": 20}))
        client.give({"type": "websocket.receive", "text": HELLO})
        await frame(client)
        await asyncio.sleep(0.06)
        client.give({"type": "websocket.receive", "text": json.dumps({"type": "ping", "id": "p"})})
        assert await frame(client) == {"type": "pong", "ref": "p"}

    async def test_closes_with_1013_a_client_that_does_not_read(self, make):
        app = make(limits={"max_buffered_bytes": 2000})
        incoming = asyncio.Queue()
        blocked = asyncio.Event()
        sent = []

        async def send(event):
            # The wire of this client takes no feed frame until the test lets it.
            if event["type"] == "websocket.send" and '"feed"' in event["text"]:
                await blocked.wait()
            sent.append(event)

        scope = {"type": "websocket", "path": "/ws", "headers": []}
        task = asyncio.ensure_future(app(scope, incoming.get, send))
        join = json.dumps({"type": "join", "id": "j", "room": "n"})
        incoming.put_nowait({"type": "websocket.connect"})
        incoming.put_nowait({"type": "websocket.receive", "text": HELLO})
        incoming.put_nowait({"type": "websocket.receive", "text": join})
        await asyncio.sleep(0.01)
        for index in range(100):
            data = {"type": "note", "id": str(index), "attributes": {"title": "t" * 100}}
            await app.server.publish("n", {"data": data})
        blocked.set()
        await asyncio.sleep(0.01)
        assert sent[-1] == {"type": "websocket.close", "code": 1013, "reason": "too slow"}
        # The server did not keep the 100 frames: it stopped at the limit.
        assert len(sent) < 20
        incoming.put_nowait({"type": "websocket.disconnect", "code": 1013})
        await asyncio.wait_for(task, 2)

    async def test_relays_a_write_to_the_other_members_and_not_to_the_sender(self, make):
        app = make()
        a, b = await socket(app), await socket(app)
        for client in (a, b):
            client.give({"type": "websocket.receive", "text": HELLO})
            await frame(client)
            client.give(
                {"type": "websocket.receive", "text": json.dumps({"type": "join", "id": "j", "room": "n"})}
            )
            assert (await frame(client))["type"] == "ack"
        op = {"op": "upsert", "document": {"data": {"type": "note", "id": "1"}}}
        a.give(
            {
                "type": "websocket.receive",
                "text": json.dumps({"type": "write", "id": "w", "room": "n", "op": op}),
            }
        )
        assert (await frame(a))["ref"] == "w"
        assert (await frame(b))["type"] == "feed"


class TestSse:
    async def test_opens_a_stream_with_a_connection_id_and_takes_frames_by_post(self, make):
        app = make()
        client, connection, start = await stream(app)
        assert (b"content-type", b"text/event-stream") in start["headers"]
        assert await post(app, connection, HELLO) == (202, None)
        assert (await event(client))["type"] == "welcome"
        await post(app, connection, '{"type":"join"}')
        assert (await event(client))["code"] == "invalid-message"

    async def test_answers_404_to_a_post_for_a_stream_that_it_does_not_have(self, make):
        status, body = await post(make(), "none", HELLO)
        assert status == 404
        assert body["errors"][0]["status"] == "404"

    async def test_needs_the_authorization_header_of_the_stream_on_each_post(self, make):
        app = make()
        client, connection, _ = await stream(app, {"Authorization": "Bearer one"})
        assert (await post(app, connection, HELLO, {"Authorization": "Bearer two"}))[0] == 403
        assert (await post(app, connection, HELLO))[0] == 403
        assert (await post(app, connection, HELLO, {"Authorization": "Bearer one"}))[0] == 202
        assert (await event(client))["type"] == "welcome"

    async def test_refuses_a_post_that_is_larger_than_the_message_limit(self, make):
        app = make(Server(limits={"max_message_bytes": 1000}))
        _, connection, _ = await stream(app)
        assert (await post(app, connection, "x" * 2000))[0] == 413
        # The answer does not wait for the end of the body.
        client = Client(app, http("POST", "/sse"))
        client.give({"type": "http.request", "body": b"x" * 1001, "more_body": True})
        assert (await client.next())["status"] == 413

    async def test_answers_503_to_a_new_stream_over_max_connections(self, make):
        app = make(limits={"max_connections": 1})
        await stream(app)
        status, _ = await request(app, "GET", "/sse")
        assert status == 503

    async def test_ends_the_stream_when_the_server_closes_the_session(self, make):
        app = make()
        client, connection, _ = await stream(app)
        await post(app, connection, json.dumps({"type": "hello", "versions": [99]}))
        assert (await event(client))["code"] == "unsupported-version"
        assert await client.next() == {"type": "http.response.body", "body": b"", "more_body": False}
        await client.done()
        assert app.hub.streams == {}

    async def test_ends_the_session_when_the_client_stops_the_stream(self, make):
        ended = []
        app = make(Server(on_session_end=ended.append))
        client, connection, _ = await stream(app)
        await post(app, connection, HELLO)
        await event(client)
        client.give({"type": "http.disconnect"})
        await client.done()
        assert len(ended) == 1
        assert app.hub.size == 0
        assert (await post(app, connection, HELLO))[0] == 404

    async def test_runs_the_frames_of_one_stream_in_order(self, make):
        app = make()
        client, connection, _ = await stream(app)
        await post(app, connection, HELLO)
        await event(client)
        for index in range(20):
            await post(app, connection, json.dumps({"type": "ping", "id": f"p{index}"}))
        assert [(await event(client))["ref"] for _ in range(20)] == [f"p{index}" for index in range(20)]

    async def test_sends_a_comment_line_to_an_idle_stream(self, make, monkeypatch):
        monkeypatch.setattr(asgi, "HEARTBEAT", 0.02)
        client, _, _ = await stream(make())
        assert (await client.next())["body"] == b": ping\n\n"

    async def test_joins_the_parts_of_a_post_and_drops_one_that_the_client_stops(self, make):
        app = make()
        client, connection, _ = await stream(app)
        scope = http("POST", "/sse", {"Dovetail-Connection": connection})
        stopped = Client(app, scope)
        stopped.give({"type": "http.request", "body": HELLO.encode(), "more_body": True})
        stopped.give({"type": "http.disconnect"})
        await stopped.done()
        assert stopped.outgoing.empty()
        parts = Client(app, scope)
        parts.give({"type": "http.request", "body": HELLO[:9].encode(), "more_body": True})
        parts.give({"type": "http.request", "body": HELLO[9:].encode()})
        assert await parts.next() == {"type": "http.response.start", "status": 202, "headers": []}
        assert (await event(client))["type"] == "welcome"

    async def test_answers_a_post_that_is_not_utf_8_with_an_error_on_the_stream(self, make):
        app = make()
        client, connection, _ = await stream(app)
        assert (await request(app, "POST", "/sse", b"\xff\xfe", {"Dovetail-Connection": connection}))[
            0
        ] == 202
        assert (await event(client))["code"] == "invalid-message"


class MemoryBus:
    """A bus in one process: it keeps each message, and gives it to each listener."""

    def __init__(self):
        self.listeners = []
        self.messages = []

    async def publish(self, message):
        self.messages.append(message)
        for listener in list(self.listeners):
            listener(message)

    async def subscribe(self, listener):
        # A real bus confirms a subscription later.
        await asyncio.sleep(0)
        self.listeners.append(listener)
        return lambda: self.listeners.remove(listener)


class TestSseWithABus:
    async def test_sends_each_frame_on_the_bus_to_the_process_of_its_stream(self, make):
        bus = MemoryBus()
        first, second = make(bus=bus), make(bus=bus)
        client, connection, _ = await stream(first)
        # The POST arrives in the other process.
        assert await post(second, connection, HELLO) == (202, None)
        assert (await event(client))["type"] == "welcome"
        assert (await post(second, "none", HELLO))[0] == 202

    async def test_ends_the_stream_for_another_authorization_header_and_sends_no_token(self, make):
        bus = MemoryBus()
        app = make(bus=bus)
        client, connection, _ = await stream(app, {"Authorization": "Bearer one"})
        assert (await post(app, connection, HELLO, {"Authorization": "Bearer two"}))[0] == 202
        assert await client.next() == {"type": "http.response.body", "body": b"", "more_body": False}
        assert "Bearer" not in json.dumps(bus.messages)

    async def test_listens_to_the_bus_only_while_it_has_a_stream(self, make):
        bus = MemoryBus()
        app = make(bus=bus)
        assert bus.listeners == []
        client, _, _ = await stream(app)
        assert len(bus.listeners) == 1
        client.give({"type": "http.disconnect"})
        await client.done()
        assert bus.listeners == []

    async def test_opens_a_stream_only_when_it_listens_to_the_bus(self, make):
        class SlowBus(MemoryBus):
            def __init__(self):
                super().__init__()
                self.confirm = asyncio.Event()

            async def subscribe(self, listener):
                await self.confirm.wait()
                return await super().subscribe(listener)

        bus = SlowBus()
        app = make(bus=bus)
        streams = [asyncio.ensure_future(stream(app)) for _ in range(2)]
        await asyncio.sleep(0.02)
        assert [task.done() for task in streams] == [False, False]
        bus.confirm.set()
        for client, connection, _ in await asyncio.gather(*streams):
            await post(app, connection, HELLO)
            assert (await event(client))["type"] == "welcome"
        assert len(bus.listeners) == 1

    async def test_stops_listening_when_each_stream_ended_before_the_bus_was_ready(self, make):
        bus = MemoryBus()
        hub = make(bus=bus).hub
        adding = asyncio.ensure_future(hub.add_stream("s", hub.open(), ""))
        await asyncio.sleep(0)
        hub.remove_stream("s")
        await adding
        assert bus.listeners == []

    async def test_listens_again_after_a_subscription_that_failed(self, make):
        class BrokenBus(MemoryBus):
            broken = True

            async def subscribe(self, listener):
                if self.broken:
                    raise ConnectionError("the bus is down")
                return await super().subscribe(listener)

        bus = BrokenBus()
        app = make(bus=bus)
        client = Client(app, http("GET", "/sse"))
        with pytest.raises(ConnectionError):
            await client.done()
        assert (app.hub.size, app.hub.streams, app.server.connections) == (0, {}, 0)
        bus.broken = False
        client, connection, _ = await stream(app)
        await post(app, connection, HELLO)
        assert (await event(client))["type"] == "welcome"


ACTOR = {"type": "user", "id": "u2"}
TARGET = {"type": "note", "id": "1"}


class TestNotifications:
    def app(self, make):
        return make(Server(authenticate=lambda token: {"id": token}, authorize=lambda *args: True))

    async def test_lists_pages_of_notifications_and_marks_all_as_read(self, make):
        app = self.app(make)
        for index in range(3):
            await app.server.notify("u1", verb="commented", actor=ACTOR, target=TARGET, id=f"n{index}")
        headers = {"Authorization": "Bearer u1"}
        status, body = await request(
            app, "GET", "/notifications", headers=headers, query=b"filter=unread&limit=2"
        )
        assert status == 200
        assert [n["id"] for n in body["data"]] == ["n2", "n1"]
        assert body["meta"] == {"next": "n1", "unread": 3}
        _, body = await request(app, "GET", "/notifications", headers=headers, query=b"before=n1&limit=x")
        assert [n["id"] for n in body["data"]] == ["n0"]
        assert await request(app, "POST", "/notifications/read-all", headers=headers) == (
            200,
            {"meta": {"updated": 3}},
        )

    async def test_answers_401_with_no_user_and_400_for_a_filter_that_is_not_known(self, make):
        app = self.app(make)
        assert (await request(app, "GET", "/notifications"))[0] == 401
        assert (await request(app, "POST", "/notifications/read-all", headers={"Authorization": "u1"}))[
            0
        ] == 401
        headers = {"Authorization": "Bearer u1"}
        assert (await request(app, "GET", "/notifications", headers=headers, query=b"filter=other"))[0] == 400


class TestHub:
    async def test_knows_the_event_loop_of_its_connections(self, make):
        app = make()
        assert app.hub.loop is None
        await socket(app)
        assert app.hub.loop is asyncio.get_running_loop()


class TestRoutes:
    async def test_serves_the_routes_under_a_path(self, make):
        app = make(path="/dovetail/")
        assert (await request(app, "GET", "/dovetail/notifications"))[0] == 401
        assert (await request(app, "GET", "/notifications"))[0] == 404
        assert (await request(app, "GET", "/dovetailmore/notifications"))[0] == 404
        client = await socket(app, "/dovetail/ws")
        client.give({"type": "websocket.receive", "text": HELLO})
        assert (await frame(client))["type"] == "welcome"

    async def test_answers_404_to_another_path_and_426_to_a_plain_get_of_the_websocket(self, make):
        app = make()
        assert (await request(app, "GET", "/other"))[0] == 404
        assert (await request(app, "GET", "/ws"))[0] == 426
        assert (await request(app, "DELETE", "/sse"))[0] == 404

    @pytest.mark.parametrize("fallback", [False, True])
    @pytest.mark.parametrize(
        ("kind", "method", "path", "answer"),
        [
            ("http", "GET", "/d/ws", 426),
            ("http", "GET", "/d/ws/", 426),
            ("http", "DELETE", "/d/sse", 404),
            ("http", "PUT", "/d/notifications", 404),
            ("http", "GET", "/d/notifications/read-all", 404),
            ("http", "GET", "/d/notifications/", 401),
            ("http", "POST", "/d/notifications/read-all", 401),
            ("http", "GET", "/d/other", "fallback"),
            ("http", "GET", "/d", "fallback"),
            ("http", "GET", "/other", "fallback"),
            ("http", "GET", "/d/socket.io/", "fallback"),
            ("websocket", None, "/d/sse", "fallback"),
            ("websocket", None, "/ws", "fallback"),
        ],
    )
    async def test_routes_each_path(self, make, kind, method, path, answer, fallback):
        seen = []

        async def other(scope, receive, send):
            seen.append(scope["path"])

        app = make(path="/d", fallback=other if fallback else None)
        if kind == "http":
            client = Client(app, http(method, path))
        else:
            client = Client(app, {"type": "websocket", "path": path, "headers": []})
            client.give({"type": "websocket.connect"})
        await client.done()
        if answer == "fallback" and fallback:
            assert seen == [path]
            return
        first = await client.next()
        assert seen == []
        if kind == "websocket":
            assert first == {"type": "websocket.close", "code": 1008}
        else:
            assert first["status"] == (404 if answer == "fallback" else answer)

    async def test_gives_the_socket_io_paths_to_the_socket_io_app(self, make):
        app = make(path="/d", socketio={"cors_allowed_origins": []})
        for path in ("/d/socket.io", "/d/socket.io/"):
            client = Client(app, {**http("GET", path, query=b"EIO=4&transport=polling"), "server": ("h", 80)})
            client.give({"type": "http.request", "body": b"", "more_body": False})
            assert (await client.next())["status"] == 200
        assert (await request(app, "GET", "/d/socket.iox"))[0] == 404

    async def test_refuses_a_websocket_on_another_path(self, make):
        client = Client(make(), {"type": "websocket", "path": "/other", "headers": []})
        client.give({"type": "websocket.connect"})
        assert (await client.next())["type"] == "websocket.close"

    async def test_gives_each_other_path_to_the_fallback_app(self, make):
        seen = []

        async def fallback(scope, receive, send):
            seen.append((scope["type"], scope.get("path")))
            if scope["type"] == "http":
                await send({"type": "http.response.start", "status": 204, "headers": []})
                await send({"type": "http.response.body", "body": b""})

        app = make(path="/dovetail", fallback=fallback)
        client = Client(app, http("GET", "/admin"))
        assert (await client.next())["status"] == 204
        Client(app, {"type": "websocket", "path": "/chat", "headers": []})
        Client(app, {"type": "lifespan"})
        await asyncio.sleep(0)
        assert seen == [("http", "/admin"), ("websocket", "/chat"), ("lifespan", None)]
        assert (await request(app, "GET", "/dovetail/notifications"))[0] == 401

    async def test_answers_the_lifespan_events_with_no_fallback(self, make):
        app = make()
        client = Client(app, {"type": "lifespan"})
        client.give({"type": "lifespan.startup"})
        assert await client.next() == {"type": "lifespan.startup.complete"}
        client.give({"type": "lifespan.shutdown"})
        assert await client.next() == {"type": "lifespan.shutdown.complete"}
        await client.done()

    async def test_sweeps_the_old_awareness_states(self, make, monkeypatch):
        monkeypatch.setattr(asgi, "SWEEP_EVERY", 0.01)
        now = [1000.0]
        app = make(Server(clock=lambda: now[0], awareness_timeout=30))
        a, b = await socket(app), await socket(app)
        for client in (a, b):
            client.give({"type": "websocket.receive", "text": HELLO})
            await frame(client)
            client.give(
                {"type": "websocket.receive", "text": json.dumps({"type": "join", "id": "j", "room": "n"})}
            )
            await frame(client)
        a.give(
            {
                "type": "websocket.receive",
                "text": json.dumps({"type": "awareness", "room": "n", "state": {"x": 1}}),
            }
        )
        assert (await frame(b))["state"] == {"x": 1}
        now[0] += 31
        assert (await frame(b))["state"] is None

    async def test_sweeps_again_after_a_sweep_that_failed(self, make, monkeypatch):
        monkeypatch.setattr(asgi, "SWEEP_EVERY", 0.01)
        errors, sweeps = [], []
        server = Server(on_error=errors.append)

        async def sweep_awareness():
            sweeps.append(1)
            if len(sweeps) == 1:
                raise RuntimeError("the broker is down")

        monkeypatch.setattr(server, "sweep_awareness", sweep_awareness)
        await socket(make(server))
        await asyncio.sleep(0.1)
        assert [str(error) for error in errors] == ["the broker is down"]
        assert len(sweeps) > 1
