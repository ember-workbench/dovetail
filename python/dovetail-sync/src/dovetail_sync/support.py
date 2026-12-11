"""Support chat: a customer talks with the support agents of the app.

A conversation and its messages are resources in the store feed, so they work on each transport.
The customer reads them in the own per-user room, and the agents read them in rooms that only an
agent can join. A client writes with an HTTP request (the ``/support`` route of
``DovetailASGI``).

::

    desk = Desk(server, is_agent=lambda user: user["staff"])
    app = DovetailASGI(server, support=desk)
    await desk.start(customer=user, body="My export is empty")
"""

from __future__ import annotations

import contextlib
import copy
import datetime
import json
import time
import uuid
from collections.abc import Callable, Iterator
from typing import Any, Protocol

from . import protocol
from .server import call, user_id_of

CONVERSATION_TYPE = "support-conversation"
MESSAGE_TYPE = "support-message"
#: What a client asks. ``start`` makes a conversation with its first message.
ACTIONS = ("start", "send", "close", "reopen", "assign", "read")
STATES = ("open", "closed")
#: Who wrote a message. A ``system`` message tells an event, as "closed".
ROLES = ("customer", "agent", "system")
#: The events that a ``system`` message tells.
EVENTS = ("closed", "reopened", "assigned")
#: The most characters of the body of a message.
MAX_BODY = 5000
#: The most characters of the subject of a conversation.
MAX_SUBJECT = 200
#: The room of the agents: each conversation goes there. Only an agent can join it.
INBOX_ROOM = "support-inbox"
#: The most bytes of a request body: the longest message in UTF-8, and the rest of the request.
MAX_REQUEST = 32 * 1024
#: The most characters of a message on its conversation.
EXCERPT = 140

Conversation = dict[str, Any]
Message = dict[str, Any]

_PREFIX = "support:"
_NOT_FOUND = "There is no such conversation"
_TITLES = {400: "Bad request", 401: "Unauthorized", 405: "Method not allowed", 413: "Content too large"}
#: The default of ``assign``: the agent that asks gets the conversation.
SELF: Any = object()


class SupportError(Exception):
    """A request that the support chat refuses. ``status`` is the HTTP status of the answer."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


def room(conversation_id: str) -> str:
    """The room of one conversation, for the agents. The customer reads the own per-user room."""
    if not conversation_id:
        raise ValueError("dovetail: support.room needs a conversation id")
    return f"{_PREFIX}{conversation_id}"


def is_support_room(name: str) -> bool:
    """True for the inbox room and for the room of a conversation: the rooms of the agents."""
    return name == INBOX_ROOM or name.startswith(_PREFIX)


class SupportStore(Protocol):
    """Keeps the conversations and the messages.

    The memory store is for one process and for tests: give a store on your database for
    production. Each method can be a coroutine function.
    """

    def conversation(self, id: str) -> Any:
        """The conversation with this id, or None."""

    def save_conversation(self, conversation: Conversation) -> Any:
        """Stores a new conversation, or the new state of a conversation."""

    def latest(self, customer_id: str) -> Any:
        """The newest conversation of a customer, or None."""

    def inbox(self, limit: int) -> Any:
        """The conversations, the one with the newest message first. ``limit`` is the most to give."""

    def add_message(self, message: Message) -> Any:
        """Stores a new message."""

    def messages(self, conversation_id: str, limit: int) -> Any:
        """The last ``limit`` messages of a conversation, the oldest first."""


class MemorySupportStore:
    """The conversations in the memory of one process. For one process, and for tests."""

    def __init__(self) -> None:
        self._conversations: dict[str, Conversation] = {}
        self._messages: dict[str, list[Message]] = {}

    def conversation(self, id: str) -> Conversation | None:
        return copy.deepcopy(self._conversations.get(id))

    def save_conversation(self, conversation: Conversation) -> None:
        self._conversations[conversation["id"]] = copy.deepcopy(conversation)

    def latest(self, customer_id: str) -> Conversation | None:
        own = [c for c in self._conversations.values() if _customer_of(c) == customer_id]
        return copy.deepcopy(own[-1]) if own else None

    def inbox(self, limit: int) -> list[Conversation]:
        # The sort keeps the order of two conversations of the same time: the newest first.
        newest = sorted(reversed(self._conversations.values()), key=_time_of, reverse=True)
        return [copy.deepcopy(conversation) for conversation in newest[: max(limit, 0)]]

    def add_message(self, message: Message) -> None:
        id = message["relationships"]["conversation"]["data"]["id"]
        self._messages.setdefault(id, []).append(copy.deepcopy(message))

    def messages(self, conversation_id: str, limit: int) -> list[Message]:
        found = self._messages.get(conversation_id, [])
        return [copy.deepcopy(message) for message in (found[-limit:] if limit > 0 else [])]


class Desk:
    """The support chat of a Dovetail server.

    ``is_agent``: a function that gets a user and gives True for a support agent. An agent reads
    and answers each conversation (default: no user is an agent). ``id``: a function that makes
    the id of a conversation and of a message. ``name_of``: a function that gives the name of a
    user (default: its ``name``). ``on_message``: a function that gets ``(message, conversation)``
    for each message of a customer or of an agent after it is stored, as to send an email to a
    customer that is away. An error of it goes to ``on_error``, and the message stays.
    ``history``: the most messages that a member that joins gets for one conversation.
    ``inbox_size``: the most conversations that an agent that joins the inbox gets. ``otel``: the
    OpenTelemetry API, an object with ``trace`` and ``propagate`` (default: the ``opentelemetry``
    package, when the app has it; None for no traces). ``is_agent`` and ``on_message`` can be
    coroutine functions.
    """

    def __init__(
        self,
        server: Any,
        *,
        store: SupportStore | None = None,
        clock: Callable[[], float] = time.time,
        id: Callable[[], str] | None = None,
        is_agent: Callable[[Any], Any] | None = None,
        name_of: Callable[[Any], str | None] | None = None,
        on_message: Callable[[Message, Conversation], Any] | None = None,
        on_error: Callable[[Exception], Any] | None = None,
        history: int = 200,
        inbox_size: int = 200,
        otel: Any = "default",
    ) -> None:
        self.server = server
        self.history = history
        self.inbox_size = inbox_size
        self._store: SupportStore = store or MemorySupportStore()
        self._clock = clock
        self._make_id = id or (lambda: str(uuid.uuid4()))
        self._is_agent = is_agent
        self._name_of = name_of or _name_of
        self._on_message = on_message
        self._on_error = on_error
        self._otel = _opentelemetry() if otel == "default" else otel
        self._stops = [server.guard(self._guard), server.snapshot(self._snapshot)]

    async def start(self, *, customer: Any, body: str, subject: str | None = None) -> dict[str, Any]:
        """Starts a conversation of a customer with its first message.

        When the customer has an open conversation, the message goes into that one. Gives
        ``{"conversation": ..., "message": ...}``.
        """
        customer_id = user_id_of(customer)
        found = await call(self._store.latest, customer_id)
        is_open = found is not None and found["attributes"]["state"] == "open"
        id = found["id"] if is_open else self._make_id()
        with self._span("start", id) as set_role:
            set_role("customer")
            text = self._body(body)
            conversation: Conversation = (
                found
                if is_open
                else {
                    "type": CONVERSATION_TYPE,
                    "id": id,
                    "attributes": {
                        "subject": self._subject(subject),
                        "state": "open",
                        "customerName": self._name_of(customer),
                        "assigneeName": None,
                        "lastMessage": None,
                        "lastMessageAt": None,
                        "waitingOn": "agent",
                        "customerUnread": 0,
                        "agentUnread": 0,
                        "createdAt": self._now(),
                        "closedAt": None,
                        "traceparent": self._active_trace(),
                    },
                    "relationships": {
                        "customer": {"data": {"type": "user", "id": customer_id}},
                        "assignee": {"data": None},
                    },
                }
            )
            message = await self._say(conversation, customer, "customer", text)
            return {"conversation": conversation, "message": message}

    async def send(self, *, conversation_id: str, author: Any, body: str) -> Message:
        """Adds a message of the customer or of an agent to an open conversation."""
        with self._span("send", conversation_id) as set_role:
            conversation, role = await self._found(conversation_id, author, set_role)
            if conversation["attributes"]["state"] == "closed":
                raise SupportError(422, "The conversation is closed")
            return await self._say(conversation, author, role, self._body(body))

    async def close(self, id: str, user: Any) -> Conversation:
        """Closes a conversation. The customer can, and each agent."""
        return await self._set_state("close", id, user)

    async def reopen(self, id: str, user: Any) -> Conversation:
        """Opens a closed conversation again."""
        return await self._set_state("reopen", id, user)

    async def assign(self, id: str, agent: Any, assignee: Any = SELF) -> Conversation:
        """Gives a conversation to an agent. Only an agent can.

        With no ``assignee``, ``agent`` itself gets the conversation. ``assignee`` is another
        agent, or None for no agent.
        """
        with self._span("assign", id) as set_role:
            conversation, role = await self._found(id, agent, set_role)
            if role != "agent":
                raise SupportError(403, "Only an agent can do this")
            to = agent if assignee is SELF else assignee
            if to is not None and not await self._agent(to):
                raise SupportError(422, "The user is not an agent")
            to_id = None if to is None else user_id_of(to)
            now = conversation["relationships"]["assignee"]["data"]
            if (now["id"] if now else None) == to_id:
                return conversation
            conversation["relationships"]["assignee"]["data"] = (
                {"type": "user", "id": to_id} if to_id else None
            )
            conversation["attributes"]["assigneeName"] = None if to is None else self._name_of(to)
            await self._put_conversation(conversation)
            if to is not None:
                await self._put_message(conversation, to, "system", "", "assigned")
            return conversation

    async def read(self, id: str, user: Any) -> Conversation:
        """The user read the conversation: the count of the side of the user becomes 0."""
        with self._span("read", id) as set_role:
            conversation, role = await self._found(id, user, set_role)
            count = "customerUnread" if role == "customer" else "agentUnread"
            if conversation["attributes"][count] == 0:
                return conversation
            conversation["attributes"][count] = 0
            await self._put_conversation(conversation)
            return conversation

    async def conversation(self, id: str) -> Conversation | None:
        """The conversation with this id, or None."""
        return await call(self._store.conversation, id)

    async def messages(self, id: str) -> list[Message]:
        """The last messages of a conversation, the oldest first."""
        return list(await call(self._store.messages, id, self.history))

    async def handle(self, method: str, authorization: str, body: bytes) -> tuple[int, dict[str, Any]]:
        """One request of the HTTP endpoint. Gives the status and the JSON:API body.

        ``POST`` with ``{"action", ...}`` and ``Authorization: Bearer <token>``. ``start`` takes
        ``body`` and the optional ``subject``. ``send`` takes ``conversationId`` and ``body``.
        ``close``, ``reopen``, ``read`` and ``assign`` take ``conversationId``; ``assign`` gives
        the conversation to the agent that asks, or to no agent with ``"assignee": null``.
        """
        if method != "POST":
            return _refuse(405)
        token = authorization[7:] if authorization.startswith("Bearer ") else None
        user = await self.server.authenticate(token)
        if user is None:
            return _refuse(401)
        if len(body) > MAX_REQUEST:
            return _refuse(413)
        try:
            asked = json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            return _refuse(400)
        if not isinstance(asked, dict):
            return _refuse(400)
        action = asked.get("action")
        if not isinstance(action, str) or action not in ACTIONS:
            return _refuse(400)
        try:
            return await self._handle(action, user, asked)
        except SupportError as error:
            return _refuse(error.status, str(error))

    def stop(self) -> None:
        """Removes the room guard and the snapshot provider."""
        for stop in self._stops:
            stop()

    async def _handle(self, action: str, user: Any, asked: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        body, id = asked.get("body"), asked.get("conversationId")
        if action == "start":
            subject = asked.get("subject")
            # A subject that is null is not valid: only a subject that is not there is.
            if not isinstance(body, str) or ("subject" in asked and not isinstance(subject, str)):
                return _refuse(400)
            started = await self.start(customer=user, body=body, subject=subject)
            return 200, {"data": started["conversation"], "included": [started["message"]]}
        if not isinstance(id, str) or not id:
            return _refuse(400)
        if action == "send":
            if not isinstance(body, str):
                return _refuse(400)
            return 200, {"data": await self.send(conversation_id=id, author=user, body=body)}
        if action == "assign":
            if asked.get("assignee") is not None:
                return _refuse(400)
            return 200, {"data": await self.assign(id, user, None if "assignee" in asked else user)}
        if action == "close":
            return 200, {"data": await self.close(id, user)}
        if action == "reopen":
            return 200, {"data": await self.reopen(id, user)}
        return 200, {"data": await self.read(id, user)}

    def _now(self) -> str:
        at = datetime.datetime.fromtimestamp(self._clock(), datetime.UTC)
        return at.isoformat(timespec="milliseconds").replace("+00:00", "Z")

    def _body(self, text: str) -> str:
        body = str(text).strip()
        if not body:
            raise SupportError(422, "The message is empty")
        if len(body) > MAX_BODY:
            raise SupportError(422, f"The message has more than {MAX_BODY} characters")
        return body

    def _subject(self, text: str | None) -> str | None:
        subject = "" if text is None else str(text).strip()
        if len(subject) > MAX_SUBJECT:
            raise SupportError(422, f"The subject has more than {MAX_SUBJECT} characters")
        return subject or None

    async def _agent(self, user: Any) -> bool:
        if user is None or self._is_agent is None:
            return False
        return (await call(self._is_agent, user)) is True

    async def _guard(self, user: Any, name: str, action: str) -> bool | None:
        """Only an agent joins the rooms of the agents, and no user writes to them."""
        if not is_support_room(name):
            return None
        return action == "join" and await self._agent(user)

    async def _snapshot(self, name: str, user: Any) -> list[dict[str, Any]] | None:
        if name == INBOX_ROOM:
            found = list(await call(self._store.inbox, self.inbox_size))
            return [{"data": found}] if found else None
        conversation = None
        if is_support_room(name):
            conversation = await call(self._store.conversation, name[len(_PREFIX) :])
        elif (
            user is not None and protocol.is_user_room(name) and name == protocol.user_room(user_id_of(user))
        ):
            conversation = await call(self._store.latest, user_id_of(user))
        if conversation is None:
            return None
        messages = await call(self._store.messages, conversation["id"], self.history)
        return [{"data": [conversation, *messages]}]

    async def _found(self, id: str, user: Any, set_role: Callable[[str], None]) -> tuple[Conversation, str]:
        """The conversation, and the side of the user in it. A user of no side gets "not found"."""
        conversation = await call(self._store.conversation, id)
        if conversation is None:
            raise SupportError(404, _NOT_FOUND)
        if _customer_of(conversation) == user_id_of(user):
            role = "customer"
        elif await self._agent(user):
            role = "agent"
        else:
            # The same answer as for a conversation that is not there, so a user learns nothing.
            raise SupportError(404, _NOT_FOUND)
        set_role(role)
        return conversation, role

    async def _put_conversation(self, conversation: Conversation) -> None:
        await call(self._store.save_conversation, conversation)
        for name in (INBOX_ROOM, room(conversation["id"]), protocol.user_room(_customer_of(conversation))):
            # A copy, because the feed log of the server keeps the document.
            await self.server.publish(name, {"data": copy.deepcopy(conversation)})

    async def _put_message(
        self, conversation: Conversation, author: Any, role: str, body: str, event: str | None = None
    ) -> Message:
        message: Message = {
            "type": MESSAGE_TYPE,
            "id": self._make_id(),
            "attributes": {
                "body": body,
                "role": role,
                "event": event,
                "authorName": self._name_of(author),
                "createdAt": self._now(),
                "traceparent": self._active_trace(),
            },
            "relationships": {
                "author": {"data": {"type": "user", "id": user_id_of(author)}},
                "conversation": {"data": {"type": CONVERSATION_TYPE, "id": conversation["id"]}},
            },
        }
        await call(self._store.add_message, message)
        for name in (room(conversation["id"]), protocol.user_room(_customer_of(conversation))):
            await self.server.publish(name, {"data": copy.deepcopy(message)})
        return message

    async def _say(self, conversation: Conversation, author: Any, role: str, body: str) -> Message:
        """Adds the message of a person: the conversation changes first, then the message goes out."""
        attributes = conversation["attributes"]
        attributes["lastMessage"] = f"{body[: EXCERPT - 1]}…" if len(body) > EXCERPT else body
        attributes["lastMessageAt"] = self._now()
        if role == "customer":
            attributes["waitingOn"] = "agent"
            attributes["agentUnread"] += 1
            attributes["customerUnread"] = 0
        else:
            attributes["waitingOn"] = "customer"
            attributes["customerUnread"] += 1
            attributes["agentUnread"] = 0
            # The first agent that answers has the conversation.
            if not conversation["relationships"]["assignee"]["data"]:
                conversation["relationships"]["assignee"]["data"] = {"type": "user", "id": user_id_of(author)}
                attributes["assigneeName"] = self._name_of(author)
        await self._put_conversation(conversation)
        message = await self._put_message(conversation, author, role, body)
        if self._on_message:
            try:
                await call(self._on_message, message, conversation)
            except Exception as error:
                if self._on_error:
                    await call(self._on_error, error)
        return message

    async def _set_state(self, action: str, id: str, user: Any) -> Conversation:
        with self._span(action, id) as set_role:
            conversation, _ = await self._found(id, user, set_role)
            closed = action == "close"
            attributes = conversation["attributes"]
            if (attributes["state"] == "closed") == closed:
                return conversation
            attributes["state"] = "closed" if closed else "open"
            attributes["closedAt"] = self._now() if closed else None
            attributes["waitingOn"] = None if closed else "agent"
            await self._put_conversation(conversation)
            await self._put_message(conversation, user, "system", "", "closed" if closed else "reopened")
            return conversation

    @contextlib.contextmanager
    def _span(self, action: str, id: str) -> Iterator[Callable[[str], None]]:
        """A span for an action. A span has ids and a role only, and never the text of a message."""
        if not self._otel:
            yield lambda role: None
            return
        tracer = self._otel.trace.get_tracer("dovetail")
        # The span records an error that goes through it, and sets its status.
        with tracer.start_as_current_span(
            f"support {action}", attributes={"dovetail.support.conversation": id}
        ) as span:
            yield lambda role: span.set_attribute("dovetail.support.role", role)

    def _active_trace(self) -> str | None:
        if not self._otel:
            return None
        carrier: dict[str, str] = {}
        self._otel.propagate.inject(carrier)
        return carrier.get("traceparent")


def _customer_of(conversation: Conversation) -> str:
    return conversation["relationships"]["customer"]["data"]["id"]


def _time_of(conversation: Conversation) -> str:
    return conversation["attributes"]["lastMessageAt"] or conversation["attributes"]["createdAt"]


def _name_of(user: Any) -> str | None:
    name = user.get("name") if isinstance(user, dict) else getattr(user, "name", None)
    return name if isinstance(name, str) else None


def _refuse(status: int, title: str | None = None) -> tuple[int, dict[str, Any]]:
    return status, {"errors": [{"status": str(status), "title": title or _TITLES[status]}]}


def _opentelemetry() -> Any:
    try:
        from opentelemetry import propagate, trace
    except ImportError:
        return None
    import types

    return types.SimpleNamespace(propagate=propagate, trace=trace)
