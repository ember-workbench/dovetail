import json
import threading

import pytest
from asgiref.sync import sync_to_async
from django.core.exceptions import ImproperlyConfigured
from dovetail_sync.support import Desk, MemorySupportStore, SupportError

import dovetail_django
from dovetail_django import support
from dovetail_django.asgi import application
from dovetail_django.models import SupportConversation, SupportMessage
from tests.app.models import User
from tests.conftest import connect, send

ANA = {"id": "u1", "name": "Ana"}
BEN = {"id": "u2", "name": "Ben"}
SAM = {"id": "a1", "name": "Sam"}
KIM = {"id": "a2", "name": "Kim"}
TOLD = []
THREADS = []


@sync_to_async
def run(work):
    return work()


def authenticate(token):
    return {"id": token, "name": token.upper()}


HOOKS = {"AUTHENTICATE": authenticate, "AUTHORIZE": lambda *args: True}


def is_agent(user):
    # A sync hook runs in a thread, so it can use the ORM.
    THREADS.append(threading.current_thread() is threading.main_thread())
    SupportConversation.objects.count()
    return str(user["id"] if isinstance(user, dict) else user.id).startswith("a")


def on_message(message, conversation):
    TOLD.append((conversation["id"], message["attributes"]["role"], SupportMessage.objects.count()))


@pytest.fixture(autouse=True)
def signed_in(configure):
    configure(**HOOKS, SUPPORT={"IS_AGENT": "tests.test_support.is_agent"})
    yield
    SupportConversation.objects.all().delete()
    SupportMessage.objects.all().delete()
    TOLD.clear()
    THREADS.clear()


def ops(wire):
    found = [op for frame in wire.frames if frame["type"] == "feed" for op in frame["ops"]]
    wire.frames.clear()
    return found


async def post(app, token, body, path="/dovetail/support"):
    """A whole request to the support route. Gives the status and the JSON body."""
    sent = []
    scope = {
        "type": "http",
        "method": "POST",
        "path": path,
        "headers": [(b"authorization", f"Bearer {token}".encode())],
        "query_string": b"",
    }

    async def receive():
        return {"type": "http.request", "body": json.dumps(body).encode(), "more_body": False}

    async def reply(event):
        sent.append(event)

    await app(scope, receive, reply)
    return sent[0]["status"], json.loads(sent[1]["body"])


class TestDesk:
    async def test_has_one_desk_for_the_process_with_the_conversations_in_the_database(self):
        assert support.desk() is support.desk()
        started = await support.astart(ANA, "My export is empty", subject="Export")
        id = started["conversation"]["id"]
        assert await SupportConversation.objects.acount() == 1
        assert await SupportMessage.objects.acount() == 1
        other = Desk(dovetail_django.server(), store=support.ModelSupportStore(), is_agent=is_agent)
        assert await other.conversation(id) == started["conversation"]
        assert await other.messages(id) == [started["message"]]
        other.stop()

    async def test_does_each_action_and_keeps_the_new_state(self):
        started = await support.astart(ANA, "One")
        id = started["conversation"]["id"]
        assert (await support.astart(ANA, "Two"))["conversation"]["id"] == id
        reply = await support.asend(id, SAM, "I will look")
        assert reply["attributes"]["role"] == "agent"
        conversation = await support.aconversation(id)
        assert conversation["relationships"]["assignee"]["data"] == {"type": "user", "id": "a1"}
        assert conversation["attributes"]["customerUnread"] == 1
        assert (await support.aread(id, ANA))["attributes"]["customerUnread"] == 0
        assert (await support.aassign(id, SAM, KIM))["attributes"]["assigneeName"] == "Kim"
        assert (await support.aassign(id, KIM))["attributes"]["assigneeName"] == "Kim"
        assert (await support.aassign(id, KIM, None))["relationships"]["assignee"]["data"] is None
        assert (await support.aclose(id, ANA))["attributes"]["state"] == "closed"
        with pytest.raises(SupportError, match="The conversation is closed"):
            await support.asend(id, ANA, "More")
        assert (await support.areopen(id, SAM))["attributes"]["state"] == "open"
        with pytest.raises(SupportError, match="There is no such conversation"):
            await support.asend(id, BEN, "Hi")
        with pytest.raises(SupportError, match="Only an agent can do this"):
            await support.aassign(id, ANA)
        events = [m["attributes"]["event"] or m["attributes"]["body"] for m in await support.amessages(id)]
        assert events == ["One", "Two", "I will look", "assigned", "closed", "reopened"]
        assert await SupportConversation.objects.acount() == 1
        row = await SupportConversation.objects.aget(uid=id)
        assert (row.customer_id, row.state, row.payload) == ("u1", "open", await support.aconversation(id))
        assert await support.aconversation("none") is None

    async def test_runs_a_sync_rule_for_the_agents_in_a_thread(self):
        started = await support.astart(ANA, "Hi")
        await support.asend(started["conversation"]["id"], SAM, "Hello")
        assert THREADS and not any(THREADS)

    async def test_takes_its_options_from_the_settings(self, configure):
        store = MemorySupportStore()
        errors = []
        configure(
            **HOOKS,
            SUPPORT={
                "IS_AGENT": lambda user: user["id"] == "u2",
                "STORE": store,
                "ON_MESSAGE": "tests.test_support.on_message",
                "ON_ERROR": errors.append,
                "NAME_OF": lambda user: user["name"].lower(),
                "HISTORY": 1,
                "INBOX_SIZE": 1,
            },
        )
        started = await support.astart(ANA, "Hi")
        id = started["conversation"]["id"]
        assert started["conversation"]["attributes"]["customerName"] == "ana"
        assert store.conversation(id) is not None
        assert await SupportConversation.objects.acount() == 0
        assert (await support.asend(id, BEN, "Hello"))["attributes"]["role"] == "agent"
        assert [*TOLD] == [(id, "customer", 0), (id, "agent", 0)]
        assert [m["attributes"]["body"] for m in await support.amessages(id)] == ["Hello"]
        assert (support.desk().history, support.desk().inbox_size) == (1, 1)
        assert errors == []

    async def test_takes_a_store_by_its_dotted_path(self, configure):
        configure(**HOOKS, SUPPORT={"STORE": "dovetail_sync.support.MemorySupportStore"})
        await support.astart(ANA, "Hi")
        assert await SupportConversation.objects.acount() == 0

    async def test_needs_the_settings_entry(self, configure):
        configure(**HOOKS)
        with pytest.raises(ImproperlyConfigured, match="SUPPORT"):
            support.desk()
        with pytest.raises(ImproperlyConfigured, match="SUPPORT"):
            await support.astart(ANA, "Hi")
        assert (await post(application(), "u1", {"action": "start", "body": "Hi"}))[0] == 404

    async def test_has_the_names_of_the_plain_package(self):
        assert support.room("x1") == "support:x1"
        assert support.is_support_room("support-inbox")
        assert support.INBOX_ROOM == "support-inbox"
        assert (support.CONVERSATION_TYPE, support.MESSAGE_TYPE) == (
            "support-conversation",
            "support-message",
        )
        assert support.SupportError is SupportError


class TestStore:
    async def test_gives_the_newest_conversation_of_a_customer_and_the_inbox_in_order(self):
        store = support.ModelSupportStore()
        first = await support.astart(ANA, "One")
        await support.aclose(first["conversation"]["id"], ANA)
        second = await support.astart(ANA, "Two")
        third = await support.astart(BEN, "Three")
        ids = [first["conversation"]["id"], second["conversation"]["id"], third["conversation"]["id"]]
        assert (await store.latest("u1"))["id"] == ids[1]
        assert await store.latest("u9") is None
        assert await store.conversation("none") is None
        # The conversations of the same time: the newest first.
        assert [c["id"] for c in await store.inbox(10)] == ids[::-1]
        assert len(await store.inbox(2)) == 2
        assert await store.inbox(0) == []

    async def test_puts_the_conversation_with_the_newest_message_first(self):
        store = support.ModelSupportStore()
        conversations = []
        for index, at in enumerate(("2026-12-11T09:00:02.000Z", "2026-12-11T09:00:03.500Z", None)):
            conversation = {
                "type": "support-conversation",
                "id": f"c{index}",
                "attributes": {"state": "open", "lastMessageAt": at, "createdAt": "2026-12-11T09:00:01.000Z"},
                "relationships": {"customer": {"data": {"type": "user", "id": "u1"}}},
            }
            conversations.append(conversation)
            await store.save_conversation(conversation)
        assert [c["id"] for c in await store.inbox(10)] == ["c1", "c0", "c2"]
        conversations[2]["attributes"]["lastMessageAt"] = "2026-12-11T09:00:04.000Z"
        await store.save_conversation(conversations[2])
        assert [c["id"] for c in await store.inbox(10)] == ["c2", "c1", "c0"]
        assert await store.inbox(1) == [conversations[2]]
        assert await SupportConversation.objects.acount() == 3

    async def test_gives_the_last_messages_of_a_conversation_the_oldest_first(self):
        store = support.ModelSupportStore()
        for index in range(4):
            await store.add_message(
                {
                    "type": "support-message",
                    "id": f"m{index}",
                    "relationships": {
                        "conversation": {"data": {"type": "support-conversation", "id": f"c{index % 2}"}}
                    },
                }
            )
        assert [m["id"] for m in await store.messages("c0", 10)] == ["m0", "m2"]
        assert [m["id"] for m in await store.messages("c1", 1)] == ["m3"]
        assert await store.messages("c1", 0) == []
        assert await store.messages("none", 10) == []


class TestRooms:
    async def test_guards_the_rooms_of_the_agents_from_the_start_of_the_process(self):
        # No call to the module: the server of the settings has the guard.
        server = dovetail_django.server()
        session, wire = await connect(server, token="u1")
        for room in ("support-inbox", "support:x1"):
            await send(session, {"type": "join", "id": "j", "room": room})
            assert (await wire.next())["code"] == "forbidden"
        await connect(server, token="a1", room="support-inbox")

    async def test_does_not_guard_the_rooms_of_an_app_that_has_no_support_chat(self, configure):
        configure(**HOOKS)
        await connect(dovetail_django.server(), token="u1", room="support:x1")

    async def test_sends_to_the_customer_and_the_agents_and_gives_the_state_later(self):
        server = dovetail_django.server()
        _, customer = await connect(server, token="u1", room="user:u1")
        _, inbox = await connect(server, token="a1", room="support-inbox")
        started = await support.astart(ANA, "My export is empty")
        id = started["conversation"]["id"]
        types = ["support-conversation", "support-message"]
        assert [op["document"]["data"]["type"] for op in ops(customer)] == types
        assert [op["document"]["data"] for op in ops(inbox)] == [started["conversation"]]
        dovetail_django.reset()
        # Another process, or this process after a start: the state comes from the database.
        server = dovetail_django.server()
        _, late = await connect(server, token="a2", room="support-inbox")
        assert [c["id"] for op in ops(late) for c in op["document"]["data"]] == [id]
        _, room = await connect(server, token="a2", room=f"support:{id}")
        assert [r["type"] for op in ops(room) for r in op["document"]["data"]] == types
        _, again = await connect(server, token="u1", room="user:u1")
        assert [r["type"] for op in ops(again) for r in op["document"]["data"]] == types


class TestModels:
    async def test_takes_users_that_are_models(self, configure):
        configure(**HOOKS, SUPPORT={"IS_AGENT": lambda user: user.name == "sam"})
        ana = await User.objects.acreate(name="ana")
        sam = await User.objects.acreate(name="sam")
        started = await support.astart(ana, "Hi")
        conversation = started["conversation"]
        assert conversation["relationships"]["customer"]["data"] == {"type": "user", "id": str(ana.pk)}
        assert conversation["attributes"]["customerName"] == "ana"
        reply = await support.asend(conversation["id"], sam, "Hello")
        assert reply["relationships"]["author"]["data"] == {"type": "user", "id": str(sam.pk)}
        assert (await support.aread(conversation["id"], ana))["attributes"]["customerUnread"] == 0

    async def test_has_functions_for_sync_code(self):
        def work():
            started = support.start(ANA, "One", subject="Export")
            id = started["conversation"]["id"]
            assert started["conversation"]["attributes"]["subject"] == "Export"
            assert support.send(id, SAM, "Two")["attributes"]["body"] == "Two"
            assert support.read(id, ANA)["attributes"]["customerUnread"] == 0
            assert support.assign(id, KIM)["attributes"]["assigneeName"] == "Kim"
            assert support.assign(id, KIM, None)["attributes"]["assigneeName"] is None
            assert support.close(id, ANA)["attributes"]["state"] == "closed"
            assert support.reopen(id, SAM)["attributes"]["state"] == "open"
            assert support.conversation(id)["attributes"]["state"] == "open"
            assert len(support.messages(id)) == 5

        await run(work)

    async def test_refuses_a_sync_function_in_async_code(self):
        with pytest.raises(RuntimeError, match="sync code"):
            support.start(ANA, "Hi")


class TestEndpoint:
    async def test_serves_the_support_chat_under_the_path_of_dovetail(self):
        app = application()
        status, body = await post(app, "u1", {"action": "start", "body": "My export is empty"})
        assert status == 200
        assert body["data"]["type"] == "support-conversation"
        assert body["data"]["attributes"]["customerName"] == "U1"
        assert [m["attributes"]["body"] for m in body["included"]] == ["My export is empty"]
        id = body["data"]["id"]
        sent = await post(app, "a1", {"action": "send", "conversationId": id, "body": "I will look"})
        assert (sent[0], sent[1]["data"]["attributes"]["role"]) == (200, "agent")
        assert await post(app, "u2", {"action": "read", "conversationId": id}) == (
            404,
            {"errors": [{"status": "404", "title": "There is no such conversation"}]},
        )
        assert (await post(app, "u1", {"action": "assign", "conversationId": id}))[0] == 403
        assert (await post(app, "u1", {"action": "start", "body": " "}))[0] == 422
        assert (await post(app, "u1", {"action": "close", "conversationId": id}))[0] == 200
        assert await SupportMessage.objects.acount() == 3
