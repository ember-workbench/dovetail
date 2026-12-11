import json
import types

import pytest
from asgiref.sync import sync_to_async
from django.core.exceptions import ImproperlyConfigured
from dovetail_sync.ai import MemoryAiStore

import dovetail_django
from dovetail_django import ai
from tests.conftest import connect


@sync_to_async
def run(work):
    return work()


@pytest.fixture(autouse=True)
def signed_in(configure):
    configure(AUTHENTICATE=lambda token: {"id": token}, AUTHORIZE=lambda *args: True, AI={"THROTTLE": 0})


async def post(app, token, body):
    """A whole request to the AI route. Gives the status and the JSON body."""
    sent = []
    scope = {
        "type": "http",
        "method": "POST",
        "path": "/dovetail/ai",
        "headers": [(b"authorization", f"Bearer {token}".encode())],
        "query_string": b"",
    }

    async def receive():
        return {"type": "http.request", "body": json.dumps(body).encode(), "more_body": False}

    async def send(event):
        sent.append(event)

    await app(scope, receive, send)
    return sent[0]["status"], json.loads(sent[1]["body"])


async def member(room):
    return (await connect(dovetail_django.server(), token="u2", room=room))[1]


def states(wire):
    found = [
        op["document"]["data"]["attributes"]
        for frame in wire.frames
        if frame["type"] == "feed"
        for op in frame["ops"]
    ]
    wire.frames.clear()
    return [[a["seq"], a["state"], a["delta"] if a["text"] is None else a["text"]] for a in found]


class TestResponses:
    async def test_has_one_object_for_the_process_with_the_responses_in_the_cache(self):
        assert ai.responses() is ai.responses()
        async with ai.astream(id="r1", rooms="chat:7") as response:
            await response.append("Hel")
            assert (await ai.CacheAiStore().load("r1"))[1] == ["chat:7"]
            dovetail_django.reset()
            # Another process reads the response, and asks to stop it.
            assert (await ai.aget("r1"))["attributes"]["text"] == "Hel"
            assert await ai.acancel("r1") is True
            await response.append("lo")
            raise AssertionError("The text after a cancel must stop the block")
        assert (await ai.aget("r1"))["attributes"]["state"] == "cancelled"
        assert await ai.acancel("r1") is False

    async def test_takes_its_options_from_the_settings(self, configure):
        store = MemoryAiStore()
        configure(AI={"STORE": store, "MAX_LENGTH": 3, "CAN_CANCEL": lambda user, response: True})
        async with ai.astream(id="r1") as response:
            await response.append("Hello")
        assert store.load("r1")[0]["attributes"]["text"] == "Hel"
        assert await ai.responses().can_cancel({"id": "u9"}, response.resource) is True

    async def test_refuses_an_unknown_setting(self, configure):
        configure(AIS={})
        with pytest.raises(ImproperlyConfigured):
            ai.responses()


class TestAsync:
    async def test_sends_the_text_to_the_room_and_to_a_member_that_joins_later(self):
        wire = await member("chat:7")
        user = types.SimpleNamespace(pk=5)
        async with ai.astream(rooms="chat:7", model="m1", requester=user) as response:
            await response.append("Hel")
            await response.append("lo")
            await response.finish(stop_reason="end_turn", usage={"input_tokens": 3, "output_tokens": 2})
        assert states(wire) == [
            [0, "streaming", ""],
            [1, "streaming", "Hel"],
            [2, "streaming", "lo"],
            [3, "done", "Hello"],
        ]
        assert response.resource["relationships"]["requester"]["data"] == {"type": "user", "id": "5"}
        assert states(await member("chat:7")) == [[3, "done", "Hello"]]
        assert states(await member("chat:8")) == []


class TestSync:
    async def test_streams_a_response_with_no_await(self):
        wire = await member("chat:7")

        def work():
            with ai.stream(id="r1", rooms="chat:7") as response:
                for part in ("Hel", "lo"):
                    response.append(part)
            return ai.get("r1")

        assert (await run(work))["attributes"]["text"] == "Hello"
        assert [state[1] for state in states(wire)] == ["streaming", "streaming", "streaming", "done"]

    async def test_fails_the_response_when_the_block_raises(self):
        def work():
            with ai.stream(id="r1") as response:
                response.append("Hel")
                raise RuntimeError("The model is busy")

        with pytest.raises(RuntimeError):
            await run(work)
        attributes = (await ai.aget("r1"))["attributes"]
        assert (attributes["state"], attributes["error"]) == ("failed", "The model is busy")

    async def test_stops_the_block_after_a_cancel(self):
        def work():
            read = []
            with ai.stream(id="r1") as response:
                for part in "abcd":
                    read.append(part)
                    response.append(part)
                    if part == "b":
                        assert ai.cancel("r1") is True
            return read, response.cancelled

        assert await run(work) == (["a", "b", "c"], True)

    async def test_refuses_the_sync_functions_in_async_code(self):
        with pytest.raises(RuntimeError, match="sync code"):
            ai.get("r1")


class TestEndpoint:
    async def test_lets_the_user_that_asked_stop_the_response(self):
        app = dovetail_django.asgi.application()
        response = await ai.responses().start(id="r1", requester={"id": "u1"})
        asked = {"action": "cancel", "id": "r1"}
        assert (await post(app, "u2", asked))[0] == 403
        status, body = await post(app, "u1", asked)
        assert (status, body["data"]["attributes"]["state"]) == (200, "cancelled")
        assert response.cancelled is True
