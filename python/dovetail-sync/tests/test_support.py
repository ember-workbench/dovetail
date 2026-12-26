import copy
import json

import pytest

from dovetail_sync import support
from dovetail_sync.asgi import DovetailASGI
from dovetail_sync.server import Server
from dovetail_sync.support import Desk, MemorySupportStore, SupportError

from .conftest import connect, send, zero_log
from .test_asgi import request
from .test_locks import Clock, ops

AT = "2026-12-11T09:00:00.000Z"
ANA = {"id": "u1", "name": "Ana"}
BEN = {"id": "u2", "name": "Ben"}
SAM = {"id": "a1", "name": "Sam", "agent": True}
KIM = {"id": "a2", "name": "Kim", "agent": True}
USERS = {"u1": ANA, "u2": BEN, "a1": SAM, "a2": KIM}


def is_agent(user):
    return user.get("agent") is True


class FakeServer:
    """A server that keeps each publish. Tokens are user ids."""

    def __init__(self):
        self.feed = []
        self.providers = []
        self.guards = []

    async def publish(self, room, document):
        self.feed.append((room, copy.deepcopy(document["data"])))
        return "c1"

    def snapshot(self, provider):
        self.providers.append(provider)
        return lambda: self.providers.remove(provider)

    def guard(self, rule):
        self.guards.append(rule)
        return lambda: self.guards.remove(rule)

    async def authenticate(self, token):
        return USERS.get(token)

    def sent(self):
        """The rooms that got a resource. It takes the feed."""
        found = [f"{room} {resource['type']}" for room, resource in self.feed]
        self.feed.clear()
        return found

    async def state(self, room, user=None):
        """The resources that a member that joins the room gets."""
        found = []
        for provider in self.providers:
            for document in await provider(room, user) or []:
                found.extend(document["data"])
        return found


@pytest.fixture
def clock():
    return Clock()


@pytest.fixture
def server():
    return FakeServer()


@pytest.fixture
def make(server, clock):
    def build(**options):
        ids = iter(range(1, 100))
        arguments = {"clock": clock, "id": lambda: f"x{next(ids)}", "is_agent": is_agent, "otel": None}
        return Desk(server, **{**arguments, **options})

    return build


@pytest.fixture
def desk(make):
    return make()


def conversation_of(id, assignee=None, **attributes):
    return {
        "type": "support-conversation",
        "id": id,
        "attributes": {
            "subject": None,
            "state": "open",
            "customerName": "Ana",
            "assigneeName": None,
            "lastMessage": "My export is empty",
            "lastMessageAt": AT,
            "waitingOn": "agent",
            "customerUnread": 0,
            "agentUnread": 1,
            "createdAt": AT,
            "closedAt": None,
            "traceparent": None,
            **attributes,
        },
        "relationships": {
            "customer": {"data": {"type": "user", "id": "u1"}},
            "assignee": {"data": {"type": "user", "id": assignee} if assignee else None},
        },
    }


def message_of(id, author, body, conversation="x1", **attributes):
    return {
        "type": "support-message",
        "id": id,
        "attributes": {
            "body": body,
            "role": "agent" if author.get("agent") else "customer",
            "event": None,
            "authorName": author["name"],
            "createdAt": AT,
            "traceparent": None,
            **attributes,
        },
        "relationships": {
            "author": {"data": {"type": "user", "id": author["id"]}},
            "conversation": {"data": {"type": "support-conversation", "id": conversation}},
        },
    }


async def status_of(work):
    with pytest.raises(SupportError) as caught:
        await work
    return caught.value.status


class TestContract:
    def test_has_the_types_the_limits_and_the_rooms_of_the_protocol(self):
        assert support.CONVERSATION_TYPE == "support-conversation"
        assert support.MESSAGE_TYPE == "support-message"
        assert support.ACTIONS == ("start", "send", "close", "reopen", "assign", "read")
        assert (support.MAX_BODY, support.MAX_SUBJECT) == (5000, 200)
        assert support.MAX_REQUEST == 32 * 1024
        assert support.INBOX_ROOM == "support-inbox"
        assert support.room("x1") == "support:x1"
        with pytest.raises(ValueError, match="conversation id"):
            support.room("")
        assert support.is_support_room("support-inbox")
        assert support.is_support_room("support:x1")
        assert not support.is_support_room("supports")
        assert not support.is_support_room("user:u1")


class TestDesk:
    async def test_starts_a_conversation_with_its_first_message_for_the_customer_and_the_agents(
        self, server, desk
    ):
        started = await desk.start(customer=ANA, body="  My export is empty  ")
        assert started["conversation"] == conversation_of("x1")
        assert started["message"] == message_of("x2", ANA, "My export is empty")
        assert [f"{room} {resource['id']}" for room, resource in server.feed] == [
            "support-inbox x1",
            "support:x1 x1",
            "user:u1 x1",
            "support:x1 x2",
            "user:u1 x2",
        ]
        assert await desk.conversation("x1") == started["conversation"]
        assert await desk.messages("x1") == [started["message"]]
        assert await desk.conversation("none") is None

    async def test_takes_a_subject_and_refuses_a_bad_body_or_subject(self, desk):
        started = await desk.start(customer=ANA, body="Hi", subject=" Export ")
        assert started["conversation"]["attributes"]["subject"] == "Export"
        with pytest.raises(SupportError, match="The message is empty") as caught:
            await desk.start(customer=BEN, body="  ")
        assert caught.value.status == 422
        with pytest.raises(SupportError, match="The message has more than 5000 characters"):
            await desk.start(customer=BEN, body="x" * 5001)
        with pytest.raises(SupportError, match="The subject has more than 200 characters"):
            await desk.start(customer=BEN, body="Hi", subject="x" * 201)
        assert (await desk.start(customer=BEN, body="x" * 5000, subject="y" * 200))["message"]

    async def test_puts_a_second_start_of_a_customer_into_the_open_conversation(self, desk):
        await desk.start(customer=ANA, body="One")
        again = await desk.start(customer=ANA, body="Two", subject="Other")
        assert again["conversation"]["id"] == "x1"
        assert again["conversation"]["attributes"]["subject"] is None
        assert again["conversation"]["attributes"]["agentUnread"] == 2
        assert [m["attributes"]["body"] for m in await desk.messages("x1")] == ["One", "Two"]
        await desk.close("x1", ANA)
        fresh = await desk.start(customer=ANA, body="Three")
        assert fresh["conversation"]["id"] != "x1"

    async def test_sends_the_message_of_an_agent_gives_the_conversation_to_that_agent_and_counts(
        self, server, desk
    ):
        await desk.start(customer=ANA, body="My export is empty")
        server.sent()
        reply = await desk.send(conversation_id="x1", author=SAM, body="I will look")
        assert reply == message_of("x3", SAM, "I will look")
        assert await desk.conversation("x1") == conversation_of(
            "x1",
            "a1",
            lastMessage="I will look",
            waitingOn="customer",
            customerUnread=1,
            agentUnread=0,
            assigneeName="Sam",
        )
        assert server.sent() == [
            "support-inbox support-conversation",
            "support:x1 support-conversation",
            "user:u1 support-conversation",
            "support:x1 support-message",
            "user:u1 support-message",
        ]
        await desk.send(conversation_id="x1", author=KIM, body="Me too")
        await desk.send(conversation_id="x1", author=ANA, body="Thanks")
        attributes = (await desk.conversation("x1"))["attributes"]
        assert (attributes["waitingOn"], attributes["customerUnread"], attributes["agentUnread"]) == (
            "agent",
            0,
            1,
        )
        assert attributes["assigneeName"] == "Sam"

    async def test_keeps_only_the_start_of_a_long_message_on_the_conversation(self, desk):
        started = await desk.start(customer=ANA, body="x" * 300)
        assert started["conversation"]["attributes"]["lastMessage"] == "x" * 139 + "…"
        exact = await desk.start(customer=BEN, body="y" * 140)
        assert exact["conversation"]["attributes"]["lastMessage"] == "y" * 140

    async def test_refuses_a_message_of_a_user_that_is_not_in_the_conversation_and_one_to_a_closed_one(
        self, desk
    ):
        await desk.start(customer=ANA, body="Hi")
        with pytest.raises(SupportError, match="There is no such conversation") as caught:
            await desk.send(conversation_id="x1", author=BEN, body="Hi")
        assert caught.value.status == 404
        assert await status_of(desk.send(conversation_id="none", author=SAM, body="Hi")) == 404
        await desk.close("x1", SAM)
        with pytest.raises(SupportError, match="The conversation is closed") as caught:
            await desk.send(conversation_id="x1", author=ANA, body="Hi")
        assert caught.value.status == 422

    async def test_closes_and_opens_a_conversation_again_with_a_message_for_each_event(
        self, server, desk, clock
    ):
        await desk.start(customer=ANA, body="My export is empty")
        server.sent()
        clock.tick(60)
        closed = await desk.close("x1", SAM)
        later = "2026-12-11T09:01:00.000Z"
        assert closed == conversation_of("x1", state="closed", closedAt=later, waitingOn=None)
        assert server.sent() == [
            "support-inbox support-conversation",
            "support:x1 support-conversation",
            "user:u1 support-conversation",
            "support:x1 support-message",
            "user:u1 support-message",
        ]
        assert (await desk.messages("x1"))[1] == message_of(
            "x3", SAM, "", role="system", event="closed", createdAt=later
        )
        assert await desk.close("x1", ANA) == closed
        assert server.sent() == []

        opened = await desk.reopen("x1", ANA)
        assert opened == conversation_of("x1", state="open", closedAt=None, waitingOn="agent")
        event = (await desk.messages("x1"))[2]["attributes"]
        assert (event["role"], event["event"], event["authorName"]) == ("system", "reopened", "Ana")
        assert await status_of(desk.close("x1", BEN)) == 404

    async def test_lets_an_agent_take_a_conversation_give_it_to_another_agent_and_give_it_back(self, desk):
        await desk.start(customer=ANA, body="Hi")
        mine = await desk.assign("x1", SAM)
        assert mine["attributes"]["assigneeName"] == "Sam"
        assert mine["relationships"]["assignee"]["data"] == {"type": "user", "id": "a1"}
        event = (await desk.messages("x1"))[1]["attributes"]
        assert (event["role"], event["event"], event["authorName"]) == ("system", "assigned", "Sam")
        assert await desk.assign("x1", KIM, SAM) == mine
        assert len(await desk.messages("x1")) == 2
        hers = await desk.assign("x1", SAM, KIM)
        assert hers["relationships"]["assignee"]["data"] == {"type": "user", "id": "a2"}
        none = await desk.assign("x1", KIM, None)
        assert none["relationships"]["assignee"]["data"] is None
        assert none["attributes"]["assigneeName"] is None
        assert len(await desk.messages("x1")) == 3
        with pytest.raises(SupportError, match="Only an agent can do this") as caught:
            await desk.assign("x1", ANA)
        assert caught.value.status == 403
        with pytest.raises(SupportError, match="The user is not an agent") as caught:
            await desk.assign("x1", SAM, ANA)
        assert caught.value.status == 422

    async def test_sets_the_count_of_a_side_to_zero_when_that_side_reads(self, server, desk):
        await desk.start(customer=ANA, body="Hi")
        await desk.send(conversation_id="x1", author=SAM, body="Hello")
        await desk.send(conversation_id="x1", author=SAM, body="Are you there?")
        assert (await desk.conversation("x1"))["attributes"]["customerUnread"] == 2
        server.sent()
        assert (await desk.read("x1", ANA))["attributes"]["customerUnread"] == 0
        assert len(server.sent()) == 3
        await desk.read("x1", ANA)
        await desk.read("x1", SAM)
        assert server.sent() == []
        await desk.send(conversation_id="x1", author=ANA, body="Yes")
        assert (await desk.read("x1", KIM))["attributes"]["agentUnread"] == 0
        assert await status_of(desk.read("x1", BEN)) == 404

    async def test_lets_only_an_agent_join_the_rooms_of_the_agents_and_no_user_write_to_them(
        self, server, desk
    ):
        (rule,) = server.guards
        assert await rule(SAM, "support-inbox", "join") is True
        assert await rule(SAM, "support:x1", "join") is True
        assert await rule(ANA, "support-inbox", "join") is False
        assert await rule(ANA, "support:x1", "join") is False
        assert await rule(None, "support:x1", "join") is False
        assert await rule(SAM, "support:x1", "write") is False
        assert await rule(ANA, "note:1", "join") is None
        assert await rule(ANA, "user:u1", "join") is None

    async def test_has_no_agent_until_the_host_gives_the_rule(self, server, make):
        desk = make(is_agent=None)
        assert await server.guards[0](SAM, "support-inbox", "join") is False
        await desk.start(customer=ANA, body="Hi")
        assert await status_of(desk.send(conversation_id="x1", author=SAM, body="Hello")) == 404

    async def test_takes_a_rule_for_the_agents_that_is_a_coroutine_function(self, server, make):
        async def rule(user):
            return user.get("agent") is True

        desk = make(is_agent=rule)
        assert await server.guards[0](SAM, "support-inbox", "join") is True
        assert await server.guards[0](ANA, "support-inbox", "join") is False
        await desk.start(customer=ANA, body="Hi")
        assert (await desk.send(conversation_id="x1", author=SAM, body="Hello"))["id"] == "x3"

    async def test_gives_the_state_to_a_member_that_joins_later(self, server, desk):
        await desk.start(customer=ANA, body="One")
        await desk.close("x1", ANA)
        await desk.start(customer=ANA, body="Two")
        await desk.start(customer=BEN, body="Three")

        async def ids(room, user):
            return [resource["id"] for resource in await server.state(room, user)]

        # The inbox: each conversation, the one with the newest message first.
        assert await ids("support-inbox", SAM) == ["x6", "x4", "x1"]
        # The room of a conversation: the conversation, then its messages.
        assert await ids("support:x1", SAM) == ["x1", "x2", "x3"]
        # The room of a customer: the newest conversation of the customer, then its messages.
        assert await ids("user:u1", ANA) == ["x4", "x5"]
        assert await ids("user:u9", {"id": "u9", "name": "New"}) == []
        assert await ids("user:u1", None) == []
        assert await ids("user:u1", BEN) == []
        assert await ids("note:1", ANA) == []
        assert await ids("support:none", SAM) == []

    async def test_puts_the_conversation_with_the_newest_message_first_in_the_inbox(
        self, server, desk, clock
    ):
        await desk.start(customer=ANA, body="One")
        clock.tick(1)
        await desk.start(customer=BEN, body="Two")
        clock.tick(1)
        await desk.send(conversation_id="x1", author=ANA, body="Three")
        assert [c["id"] for c in await server.state("support-inbox", SAM)] == ["x1", "x3"]

    async def test_gives_only_the_last_messages_and_the_first_conversations(self, server, make):
        desk = make(history=2, inbox_size=1)
        await desk.start(customer=ANA, body="One")
        await desk.send(conversation_id="x1", author=ANA, body="Two")
        await desk.send(conversation_id="x1", author=ANA, body="Three")
        await desk.start(customer=BEN, body="Four")
        found = await server.state("support:x1", SAM)
        assert [m["attributes"]["body"] for m in found[1:]] == ["Two", "Three"]
        assert [m["attributes"]["body"] for m in await desk.messages("x1")] == ["Two", "Three"]
        assert len(await server.state("support-inbox", SAM)) == 1

    def test_has_limits_of_200_for_the_history_and_the_inbox(self, desk):
        assert (desk.history, desk.inbox_size) == (200, 200)

    async def test_tells_the_host_each_message_of_a_person_and_keeps_the_message_when_the_host_fails(
        self, make
    ):
        told, errors = [], []

        async def on_message(message, conversation):
            told.append(
                f"{conversation['id']} {message['attributes']['role']} {message['attributes']['body']}"
            )
            if message["attributes"]["body"] == "Bad":
                raise RuntimeError("mail is down")

        desk = make(on_message=on_message, on_error=errors.append)
        await desk.start(customer=ANA, body="Hi")
        await desk.send(conversation_id="x1", author=SAM, body="Bad")
        await desk.close("x1", SAM)
        assert told == ["x1 customer Hi", "x1 agent Bad"]
        assert [str(error) for error in errors] == ["mail is down"]
        assert len(await desk.messages("x1")) == 3

    async def test_keeps_the_message_when_the_host_fails_and_has_no_error_hook(self, make):
        def on_message(message, conversation):
            raise RuntimeError("mail is down")

        desk = make(on_message=on_message)
        await desk.start(customer=ANA, body="Hi")
        assert len(await desk.messages("x1")) == 1

    async def test_shares_the_conversations_of_a_store_between_two_servers(self, make):
        store = MemorySupportStore()
        first, second = make(store=store), make(store=store, id=lambda: "other")
        await first.start(customer=ANA, body="Hi")
        await second.send(conversation_id="x1", author=SAM, body="Hello")
        assert [m["id"] for m in await first.messages("x1")] == ["x2", "other"]

    async def test_takes_users_that_are_objects_and_a_function_for_the_name(self, make):
        class User:
            id = 7
            name = "Cy"

        desk = make()
        started = await desk.start(customer=User(), body="Hi")
        assert started["conversation"]["relationships"]["customer"]["data"] == {"type": "user", "id": "7"}
        assert started["conversation"]["attributes"]["customerName"] == "Cy"
        assert started["message"]["attributes"]["authorName"] == "Cy"
        assert (await desk.send(conversation_id="x1", author=User(), body="More"))["id"] == "x3"
        named = make(name_of=lambda user: f"{user['name']}!")
        assert (await named.start(customer=ANA, body="Hi"))["message"]["attributes"]["authorName"] == "Ana!"
        no_name = await make().start(customer={"id": "u5"}, body="Hi")
        assert no_name["conversation"]["attributes"]["customerName"] is None

    def test_removes_the_guard_and_the_snapshot_provider_on_stop(self, server, desk):
        desk.stop()
        assert server.guards == []
        assert server.providers == []


class TestMemoryStore:
    def test_gives_copies_so_a_caller_cannot_change_the_store(self):
        store = MemorySupportStore()
        conversation = conversation_of("x1")
        store.save_conversation(conversation)
        conversation["attributes"]["state"] = "closed"
        store.conversation("x1")["attributes"]["state"] = "closed"
        store.latest("u1")["attributes"]["state"] = "closed"
        store.inbox(5)[0]["attributes"]["state"] = "closed"
        assert store.conversation("x1")["attributes"]["state"] == "open"
        message = message_of("x2", ANA, "Hi")
        store.add_message(message)
        message["attributes"]["body"] = "Changed"
        store.messages("x1", 5)[0]["attributes"]["body"] = "Changed"
        assert store.messages("x1", 5)[0]["attributes"]["body"] == "Hi"
        assert store.messages("x1", 0) == []
        assert store.conversation("none") is None
        assert store.latest("u9") is None


class Span:
    def __init__(self, entry):
        self.entry = entry

    def __enter__(self):
        return self

    def __exit__(self, kind, error, trace):
        # The span of OpenTelemetry records an error that goes through it.
        if error is not None:
            self.entry["error"] = str(error)
        return False

    def set_attribute(self, key, value):
        self.entry["attributes"][key] = value


class Otel:
    """The part of the OpenTelemetry API that the module uses. It keeps each span."""

    def __init__(self):
        self.spans = []
        self.trace = self
        self.propagate = self

    def get_tracer(self, name):
        return self

    def start_as_current_span(self, name, attributes=None):
        entry = {"name": name, "attributes": dict(attributes or {})}
        self.spans.append(entry)
        return Span(entry)

    def inject(self, carrier):
        carrier["traceparent"] = "00-abc-def-01"


class TestOpenTelemetry:
    async def test_makes_a_span_for_each_action_with_ids_only_and_puts_the_trace_on_the_resources(self, make):
        otel = Otel()
        desk = make(otel=otel)
        started = await desk.start(customer=ANA, body="A secret")
        await desk.send(conversation_id="x1", author=SAM, body="Another secret")
        with pytest.raises(SupportError):
            await desk.send(conversation_id="x1", author=BEN, body="Hi")
        assert started["conversation"]["attributes"]["traceparent"] == "00-abc-def-01"
        assert started["message"]["attributes"]["traceparent"] == "00-abc-def-01"
        customer = {"dovetail.support.conversation": "x1", "dovetail.support.role": "customer"}
        agent = {"dovetail.support.conversation": "x1", "dovetail.support.role": "agent"}
        assert otel.spans == [
            {"name": "support start", "attributes": customer},
            {"name": "support send", "attributes": agent},
            {
                "name": "support send",
                "attributes": {"dovetail.support.conversation": "x1"},
                "error": "There is no such conversation",
            },
        ]
        assert "secret" not in json.dumps(otel.spans)
        assert "Ana" not in json.dumps(otel.spans)

    async def test_names_a_span_for_each_action(self, make):
        otel = Otel()
        desk = make(otel=otel)
        await desk.start(customer=ANA, body="Hi")
        await desk.read("x1", SAM)
        await desk.assign("x1", SAM)
        await desk.close("x1", ANA)
        await desk.reopen("x1", ANA)
        assert [span["name"] for span in otel.spans] == [
            "support start",
            "support read",
            "support assign",
            "support close",
            "support reopen",
        ]
        assert {key for span in otel.spans for key in span["attributes"]} == {
            "dovetail.support.conversation",
            "dovetail.support.role",
        }


class TestEndpoint:
    @pytest.fixture
    def post(self, desk):
        async def call(token, body, method="POST"):
            text = body if isinstance(body, bytes) else json.dumps(body).encode()
            return await desk.handle(method, f"Bearer {token}" if token else "", text)

        return call

    async def test_starts_a_conversation_for_the_user_of_the_token(self, post, desk):
        assert await post("u1", {"action": "start", "body": "My export is empty"}) == (
            200,
            {"data": conversation_of("x1"), "included": [message_of("x2", ANA, "My export is empty")]},
        )
        assert len(await desk.messages("x1")) == 1

    async def test_takes_a_subject(self, post):
        status, answer = await post("u1", {"action": "start", "body": "Hi", "subject": "Export"})
        assert (status, answer["data"]["attributes"]["subject"]) == (200, "Export")

    async def test_sends_reads_closes_and_opens_for_the_customer(self, post, desk):
        await post("u1", {"action": "start", "body": "Hi"})
        status, answer = await post("u1", {"action": "send", "conversationId": "x1", "body": "More"})
        assert (status, answer["data"]["id"]) == (200, "x3")
        for action in ("read", "close", "reopen"):
            status, answer = await post("u1", {"action": action, "conversationId": "x1"})
            assert (status, answer["data"]["id"]) == (200, "x1")
        assert (await desk.conversation("x1"))["attributes"]["state"] == "open"

    async def test_lets_an_agent_take_a_conversation_and_give_it_back_but_not_a_customer(self, post):
        await post("u1", {"action": "start", "body": "Hi"})
        taken = await post("a1", {"action": "assign", "conversationId": "x1"})
        assert taken[1]["data"]["relationships"]["assignee"]["data"] == {"type": "user", "id": "a1"}
        back = await post("a1", {"action": "assign", "conversationId": "x1", "assignee": None})
        assert back[1]["data"]["relationships"]["assignee"]["data"] is None
        assert await post("u1", {"action": "assign", "conversationId": "x1"}) == (
            403,
            {"errors": [{"status": "403", "title": "Only an agent can do this"}]},
        )
        assert (await post("a1", {"action": "assign", "conversationId": "x1", "assignee": "a2"}))[0] == 400

    async def test_answers_404_to_a_user_that_is_not_in_the_conversation_with_no_detail(self, post):
        await post("u1", {"action": "start", "body": "Hi"})
        for action in ("send", "read", "close", "reopen"):
            assert await post("u2", {"action": action, "conversationId": "x1", "body": "Hi"}) == (
                404,
                {"errors": [{"status": "404", "title": "There is no such conversation"}]},
            )

    async def test_refuses_a_request_that_is_not_valid(self, post):
        assert await post(None, {"action": "start", "body": "Hi"}) == (
            401,
            {"errors": [{"status": "401", "title": "Unauthorized"}]},
        )
        assert (await post("nobody", {"action": "start", "body": "Hi"}))[0] == 401
        assert await post("u1", b"{") == (400, {"errors": [{"status": "400", "title": "Bad request"}]})
        assert (await post("u1", b"\xff"))[0] == 400
        assert (await post("u1", b"[]"))[0] == 400
        assert (await post("u1", {"action": "erase"}))[0] == 400
        assert (await post("u1", {"action": ["start"]}))[0] == 400
        assert (await post("u1", {"action": "start"}))[0] == 400
        assert (await post("u1", {"action": "start", "body": "Hi", "subject": 5}))[0] == 400
        assert (await post("u1", {"action": "send", "body": "Hi"}))[0] == 400
        assert (await post("u1", {"action": "send", "conversationId": "x1"}))[0] == 400
        assert (await post("u1", {"action": "close"}))[0] == 400
        assert (await post("u1", {"action": "close", "conversationId": ""}))[0] == 400
        assert await post("u1", {"action": "start", "body": "   "}) == (
            422,
            {"errors": [{"status": "422", "title": "The message is empty"}]},
        )
        assert await post("u1", {"action": "start", "body": "x" * 40_000}) == (
            413,
            {"errors": [{"status": "413", "title": "Content too large"}]},
        )
        assert await post("u1", {"action": "start", "body": "Hi"}, method="GET") == (
            405,
            {"errors": [{"status": "405", "title": "Method not allowed"}]},
        )


class TestWithAServer:
    """The desk on a real server and on the ASGI app."""

    @pytest.fixture
    def real(self):
        return Server(
            authenticate=lambda token: USERS.get(token),
            feed_log=zero_log(),
            on_warning=lambda message: None,
        )

    @pytest.fixture
    def desk(self, real, clock):
        ids = iter(range(1, 100))
        return Desk(real, clock=clock, id=lambda: f"x{next(ids)}", is_agent=is_agent, otel=None)

    async def test_lets_only_an_agent_join_and_no_user_write_with_no_hook_of_the_host(self, real, desk):
        session, session_wire, _ = await connect(real, token="u1")
        for room in ("support-inbox", "support:x1"):
            await send(session, {"type": "join", "id": "j", "room": room})
            assert session_wire.next()["code"] == "forbidden"
        agent, wire, _ = await connect(real, token="a1", room="support-inbox")
        await send(agent, {"type": "join", "id": "j", "room": "support:x1"})
        assert wire.next()["type"] == "ack"
        op = {"op": "upsert", "document": {"data": conversation_of("x1")}}
        await send(agent, {"type": "write", "id": "w", "room": "support:x1", "op": op})
        refused = wire.next()
        assert (refused["ref"], refused["code"]) == ("w", "forbidden")
        desk.stop()
        await send(session, {"type": "join", "id": "j", "room": "support-inbox"})
        assert session_wire.next()["type"] == "ack"

    async def test_sends_to_the_customer_and_to_the_agents_and_gives_the_state_later(self, real, desk):
        _, customer, _ = await connect(real, token="u1", room="user:u1")
        _, other, _ = await connect(real, token="u2", room="user:u2")
        _, inbox, _ = await connect(real, token="a1", room="support-inbox")
        await desk.start(customer=ANA, body="My export is empty")
        assert [op["document"]["data"]["id"] for op in ops(customer)] == ["x1", "x2"]
        assert [op["document"]["data"] for op in ops(inbox)] == [conversation_of("x1")]
        assert ops(other) == []
        _, late, _ = await connect(real, token="a2", room="support:x1")
        (op,) = ops(late)
        assert [resource["id"] for resource in op["document"]["data"]] == ["x1", "x2"]
        _, again, _ = await connect(real, token="u1", room="user:u1")
        found = [r["id"] for op in ops(again) for r in op["document"]["data"]]
        assert found == ["x1", "x2"]

    async def test_serves_the_route_of_the_asgi_app(self, real, desk):
        app = DovetailASGI(real, socketio=False, support=desk)
        headers = {"authorization": "Bearer u1"}
        body = json.dumps({"action": "start", "body": "My export is empty"}).encode()
        assert await request(app, "POST", "/support", body=body, headers=headers) == (
            200,
            {"data": conversation_of("x1"), "included": [message_of("x2", ANA, "My export is empty")]},
        )
        large = json.dumps({"action": "start", "body": "x" * 40_000}).encode()
        assert (await request(app, "POST", "/support", body=large, headers=headers))[0] == 413
        assert (await request(app, "GET", "/support", headers=headers))[0] == 405
        lazy = DovetailASGI(real, socketio=False, support=lambda: desk)
        body = json.dumps({"action": "read", "conversationId": "x1"}).encode()
        assert (await request(lazy, "POST", "/support", body=body, headers=headers))[0] == 200

    async def test_has_no_support_route_with_no_desk(self, real):
        app = DovetailASGI(real, socketio=False)
        assert (await request(app, "POST", "/support", body=b"{}"))[0] == 404
