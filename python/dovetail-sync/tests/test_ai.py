import json

import pytest

from dovetail_sync import ai
from dovetail_sync.ai import Cancelled, MemoryAiStore, Responses
from dovetail_sync.asgi import DovetailASGI
from dovetail_sync.server import Server

from .conftest import connect, zero_log
from .test_asgi import request
from .test_jobs import Otel
from .test_locks import Clock

ANA = {"id": "u1", "name": "Ana"}
USERS = {"u1": ANA, "u2": {"id": "u2"}, "u3": {"id": "u3", "admin": True}}


@pytest.fixture
def clock():
    return Clock()


@pytest.fixture
def server():
    return Server(
        authenticate=lambda token: USERS.get(token),
        authorize=lambda user, room, action: True,
        allow_anonymous=True,
        feed_log=zero_log(),
        on_warning=lambda message: None,
    )


@pytest.fixture
def make(server, clock):
    def build(**options):
        ids = iter(range(1, 100))
        return Responses(server, clock=clock, id=lambda: f"r{next(ids)}", **{"otel": None, **options})

    return build


@pytest.fixture
def responses(make):
    return make()


def sent(wire):
    """What each message says: the seq, the state, and the text ("=") or the delta ("+")."""
    found = []
    for frame in wire.frames:
        for op in frame["ops"] if frame["type"] == "feed" else []:
            a = op["document"]["data"]["attributes"]
            found.append(
                [a["seq"], a["state"], "+", a["delta"]]
                if a["text"] is None
                else [a["seq"], a["state"], "=", a["text"]]
            )
    wire.frames.clear()
    return found


class TestContract:
    def test_has_a_type_and_a_room_for_each_response(self):
        assert ai.TYPE == "ai-response"
        assert ai.room("r1") == "ai:r1"
        with pytest.raises(ValueError, match="response id"):
            ai.room("")


class TestResponses:
    async def test_publishes_the_start_of_a_response_to_its_room(self, server, responses):
        _, wire, _ = await connect(server, "u2", "ai:r1")
        response = await responses.start(model="m1", requester=ANA, metadata={"chat": "c7"})
        assert response.id == "r1"
        (frame,) = [frame for frame in wire.frames if frame["type"] == "feed"]
        assert frame["ops"] == [
            {
                "op": "upsert",
                "document": {
                    "data": {
                        "type": "ai-response",
                        "id": "r1",
                        "attributes": {
                            "state": "streaming",
                            "seq": 0,
                            "text": "",
                            "delta": None,
                            "model": "m1",
                            "startedAt": "2026-12-11T09:00:00.000Z",
                            "finishedAt": None,
                            "error": None,
                            "stopReason": None,
                            "usage": None,
                            "metadata": {"chat": "c7"},
                            "traceparent": None,
                        },
                        "relationships": {"requester": {"data": {"type": "user", "id": "u1"}}},
                    }
                },
            }
        ]

    async def test_sends_the_new_text_only_and_the_whole_text_at_the_end(self, server, make, clock):
        responses = make(throttle=0.05)
        _, wire, _ = await connect(server, "u2", "chat:7")
        response = await responses.start(rooms=["chat:7"])
        await response.append("Hel")
        await response.append("lo")
        await response.append(",")
        assert sent(wire) == [[0, "streaming", "=", ""], [1, "streaming", "+", "Hel"]]
        clock.tick(0.05)
        await response.append(" Ana")
        assert sent(wire) == [[2, "streaming", "+", "lo, Ana"]]
        await response.append("!")
        await response.finish(stop_reason="end_turn", usage={"input_tokens": 12, "output_tokens": 4})
        assert sent(wire) == [[3, "done", "=", "Hello, Ana!"]]
        attributes = response.resource["attributes"]
        assert attributes["finishedAt"] == "2026-12-11T09:00:00.050Z"
        assert attributes["stopReason"] == "end_turn"
        assert attributes["usage"] == {"inputTokens": 12, "outputTokens": 4}
        # A finished response takes no more text.
        await response.append("?")
        await response.fail("late")
        assert sent(wire) == []

    async def test_keeps_the_message_of_an_error(self, server, responses):
        _, wire, _ = await connect(server, "u2", "ai:r1")
        response = await responses.start()
        await response.append("Hel")
        await response.fail(RuntimeError("The model is busy"))
        assert sent(wire)[-1] == [2, "failed", "=", "Hel"]
        assert response.resource["attributes"]["error"] == "The model is busy"

    async def test_stops_a_response_on_cancel_and_the_next_text_raises(self, server, responses):
        _, wire, _ = await connect(server, "u2", "ai:r1")
        response = await responses.start()
        await response.append("Hel")
        assert await responses.cancel("r1") is True
        assert response.cancelled is True
        assert sent(wire)[-1] == [2, "cancelled", "=", "Hel"]
        with pytest.raises(Cancelled):
            await response.append("lo")
        assert await responses.cancel("r1") is False
        assert await responses.cancel("none") is False

    async def test_gives_the_whole_text_to_a_member_that_joins_later(self, server, make, clock):
        responses = make(keep=60)
        response = await responses.start(rooms="chat:7")
        await response.append("Hel")
        await response.append("lo")
        _, wire, _ = await connect(server, "u2", "chat:7")
        assert sent(wire) == [[1, "streaming", "=", "Hel"]]
        _, other, _ = await connect(server, "u2", "chat:8")
        assert sent(other) == []
        await response.finish()
        clock.tick(59)
        _, late, _ = await connect(server, "u2", "chat:7")
        assert sent(late) == [[2, "done", "=", "Hello"]]
        clock.tick(1)
        _, later, _ = await connect(server, "u2", "chat:7")
        assert sent(later) == []
        responses.stop()

    async def test_stops_a_response_that_is_too_long(self, server, make):
        responses = make(max_length=5)
        response = await responses.start()
        with pytest.raises(Cancelled):
            await response.append("Hello, Ana")
        attributes = response.resource["attributes"]
        assert (attributes["state"], attributes["text"], attributes["stopReason"]) == (
            "done",
            "Hello",
            "max_length",
        )


class TestStream:
    async def test_finishes_the_response_at_the_end_of_the_block(self, make):
        responses = make(throttle=0)
        async with responses.stream(model="m1") as response:
            await response.append("Hel")
            await response.append("lo")
            await response.finish(stop_reason="end_turn")
        attributes = response.resource["attributes"]
        assert (attributes["state"], attributes["text"], attributes["seq"]) == ("done", "Hello", 3)
        assert attributes["stopReason"] == "end_turn"
        async with responses.stream() as short:
            await short.append("Hi")
        assert short.resource["attributes"]["state"] == "done"

    async def test_reads_the_text_of_an_async_iterable(self, make):
        async def words():
            for part in ("Hel", "lo"):
                yield part

        done = await make(throttle=0).pipe(words(), model="m1")
        assert (done["attributes"]["state"], done["attributes"]["text"]) == ("done", "Hello")

    async def test_fails_the_response_when_the_block_raises(self, make):
        responses = make()
        with pytest.raises(RuntimeError, match="busy"):
            async with responses.stream() as response:
                await response.append("Hel")
                raise RuntimeError("The model is busy")
        attributes = response.resource["attributes"]
        assert (attributes["state"], attributes["error"]) == ("failed", "The model is busy")

    async def test_stops_the_block_after_a_cancel_and_does_not_raise(self, make):
        responses = make(throttle=0)
        read = []
        async with responses.stream() as response:
            for part in "abcd":
                read.append(part)
                await response.append(part)
                if part == "b":
                    await responses.cancel("r1")
        assert (response.resource["attributes"]["state"], response.resource["attributes"]["text"]) == (
            "cancelled",
            "ab",
        )
        assert read == ["a", "b", "c"]


class TestSharedStore:
    async def test_stops_the_response_in_the_process_that_writes_it(self, server, clock):
        store = MemoryAiStore()
        writer = Responses(server, store=store, throttle=0, id=lambda: "r1", clock=clock, otel=None)
        web = Responses(server, store=store, clock=clock, otel=None)
        response = await writer.start(rooms="chat:7")
        await response.append("Hel")
        assert (await web.get("r1"))["attributes"]["text"] == "Hel"
        assert await web.cancel("r1") is True
        assert response.cancelled is False
        with pytest.raises(Cancelled):
            await response.append("lo")
        attributes = (await web.get("r1"))["attributes"]
        assert (attributes["state"], attributes["text"], attributes["seq"]) == ("cancelled", "Hello", 3)


class TestOpenTelemetry:
    async def test_makes_a_span_with_the_names_of_the_genai_conventions(self, server, clock):
        otel = Otel("00-aaaa-bbbb-01")
        responses = Responses(server, clock=clock, id=lambda: "r1", otel=otel, provider="anthropic")
        async with responses.stream(model="m1") as response:
            await response.append("A secret")
            await response.finish(stop_reason="end_turn", usage={"input_tokens": 12, "output_tokens": 2})
        assert response.resource["attributes"]["traceparent"] == "00-aaaa-bbbb-01"
        assert otel.record == [
            ("tracer", "dovetail"),
            (
                "span",
                "chat m1",
                None,
                {
                    "gen_ai.operation.name": "chat",
                    "dovetail.ai.id": "r1",
                    "gen_ai.provider.name": "anthropic",
                    "gen_ai.request.model": "m1",
                },
            ),
            ("attribute", "dovetail.ai.state", "done"),
            ("attribute", "gen_ai.response.finish_reasons", ["end_turn"]),
            ("attribute", "gen_ai.usage.input_tokens", 12),
            ("attribute", "gen_ai.usage.output_tokens", 2),
        ]

    async def test_continues_the_trace_that_the_code_gives(self, server, clock):
        otel = Otel()
        responses = Responses(server, clock=clock, otel=otel)
        with pytest.raises(RuntimeError):
            async with responses.stream(traceparent="00-cccc-dddd-01"):
                raise RuntimeError("busy")
        assert otel.record[1][:3] == ("span", "chat", ("context", "00-cccc-dddd-01"))
        assert otel.record[-1] == ("attribute", "dovetail.ai.state", "failed")


class TestEndpoint:
    @pytest.fixture
    def post(self, server, responses):
        app = DovetailASGI(server, socketio=False, ai=responses)

        async def send(token, body, method="POST"):
            headers = {"authorization": f"Bearer {token}"} if token else {}
            text = body if isinstance(body, bytes) else json.dumps(body).encode()
            return await request(app, method, "/ai", body=text, headers=headers)

        return send

    async def test_lets_the_user_that_asked_stop_the_response(self, post, responses):
        response = await responses.start(requester=ANA)
        await response.append("Hel")
        status, body = await post("u1", {"action": "cancel", "id": "r1"})
        assert status == 200
        assert (body["data"]["attributes"]["state"], body["data"]["attributes"]["text"]) == (
            "cancelled",
            "Hel",
        )
        assert response.cancelled is True

    async def test_refuses_another_user_unless_the_host_lets_that_user_cancel(self, server, make):
        responses = make(can_cancel=lambda user, response: user.get("admin") is True)
        app = DovetailASGI(server, socketio=False, ai=lambda: responses)
        await responses.start(requester=ANA)
        body = json.dumps({"action": "cancel", "id": "r1"}).encode()
        for token, status in (("u2", 403), ("u3", 200)):
            headers = {"authorization": f"Bearer {token}"}
            assert (await request(app, "POST", "/ai", body=body, headers=headers))[0] == status

    async def test_refuses_a_request_that_is_not_valid(self, post, responses):
        await responses.start(requester=ANA)
        await responses.start()
        assert (await post(None, {"action": "cancel", "id": "r1"}))[0] == 401
        assert (await post("bad", {"action": "cancel", "id": "r1"}))[0] == 401
        assert (await post("u1", {"action": "cancel", "id": "r2"}))[0] == 403
        assert (await post("u1", b"{"))[0] == 400
        assert (await post("u1", b"\xff"))[0] == 400
        assert (await post("u1", {"action": "more", "id": "r1"}))[0] == 400
        assert (await post("u1", {"action": "cancel"}))[0] == 400
        assert (await post("u1", {"action": "cancel", "id": "none"}))[0] == 404
        assert (await post("u1", {"action": "cancel", "id": "x" * 5000}))[0] == 413
        assert (await post("u1", {"action": "cancel", "id": "r1"}, method="GET"))[0] == 405

    async def test_has_no_ai_route_with_no_responses(self, server):
        app = DovetailASGI(server, socketio=False)
        assert (await request(app, "POST", "/ai", body=b"{}"))[0] == 404
