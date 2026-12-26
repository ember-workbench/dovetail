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

import copy
import time
import uuid
from collections.abc import Callable
from typing import Any, Protocol

from . import protocol
from ._shared import Answer, answer, iso, refuse, text_of
from ._tracing import Tracing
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

    # skillsaw-exempt CQ-PARAM: a public constructor, and each parameter is a keyword option of the desk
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
        self._tracing = Tracing(otel)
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
            conversation = found if is_open else self._new_conversation(id, customer, subject)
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
            if self._give(conversation, to):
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

    async def handle(self, method: str, authorization: str, body: bytes) -> Answer:
        """One request of the HTTP endpoint. Gives the status and the JSON:API body.

        ``POST`` with ``{"action", ...}`` and ``Authorization: Bearer <token>``. ``start`` takes
        ``body`` and the optional ``subject``. ``send`` takes ``conversationId`` and ``body``.
        ``close``, ``reopen``, ``read`` and ``assign`` take ``conversationId``; ``assign`` gives
        the conversation to the agent that asks, or to no agent with ``"assignee": null``.
        """
        request = (method, authorization, body)
        return await answer(self.server, request, self._answer, actions=ACTIONS, most=MAX_REQUEST)

    def stop(self) -> None:
        """Removes the room guard and the snapshot provider."""
        for stop in self._stops:
            stop()

    async def _answer(self, user: Any, asked: dict[str, Any]) -> Answer:
        work = self._answer_start if asked["action"] == "start" else self._answer_known
        try:
            return await work(user, asked)
        except SupportError as error:
            return refuse(error.status, str(error))

    async def _answer_start(self, user: Any, asked: dict[str, Any]) -> Answer:
        body, subject = asked.get("body"), asked.get("subject")
        # A subject that is null is not valid: only a subject that is not there is.
        if not isinstance(body, str) or ("subject" in asked and not isinstance(subject, str)):
            return refuse(400)
        started = await self.start(customer=user, body=body, subject=subject)
        return 200, {"data": started["conversation"], "included": [started["message"]]}

    async def _answer_known(self, user: Any, asked: dict[str, Any]) -> Answer:
        """An action on a conversation that is there."""
        action, id, body = asked["action"], text_of(asked, "conversationId"), asked.get("body")
        if id is None:
            return refuse(400)
        if action == "send":
            if not isinstance(body, str):
                return refuse(400)
            return 200, {"data": await self.send(conversation_id=id, author=user, body=body)}
        if action == "assign":
            if asked.get("assignee") is not None:
                return refuse(400)
            return 200, {"data": await self.assign(id, user, None if "assignee" in asked else user)}
        change = {"close": self.close, "reopen": self.reopen, "read": self.read}[action]
        return 200, {"data": await change(id, user)}

    def _now(self) -> str:
        return iso(self._clock())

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

    def _new_conversation(self, id: str, customer: Any, subject: str | None) -> Conversation:
        return {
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
                "traceparent": self._tracing.active(),
            },
            "relationships": {
                "customer": {"data": {"type": "user", "id": user_id_of(customer)}},
                "assignee": {"data": None},
            },
        }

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
        conversation = await self._conversation_of(name, user)
        if conversation is None:
            return None
        messages = await call(self._store.messages, conversation["id"], self.history)
        return [{"data": [conversation, *messages]}]

    def _give(self, conversation: Conversation, to: Any) -> bool:
        """Makes ``to`` the assignee, or nobody for None. False when that is the assignee now."""
        id = None if to is None else user_id_of(to)
        assignee = conversation["relationships"]["assignee"]
        if (assignee["data"] or {}).get("id") == id:
            return False
        assignee["data"] = {"type": "user", "id": id} if id else None
        conversation["attributes"]["assigneeName"] = None if to is None else self._name_of(to)
        return True

    async def _conversation_of(self, name: str, user: Any) -> Conversation | None:
        """The conversation of a room: the one of an agent room, or the newest one of the user."""
        if is_support_room(name):
            return await call(self._store.conversation, name[len(_PREFIX) :])
        if user is not None and protocol.is_user_room(name) and name == protocol.user_room(user_id_of(user)):
            return await call(self._store.latest, user_id_of(user))
        return None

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
                "traceparent": self._tracing.active(),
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
            await self._tell(message, conversation)
        return message

    async def _tell(self, message: Message, conversation: Conversation) -> None:
        """Calls ``on_message``. An error of it goes to ``on_error``, and the message stays."""
        try:
            await call(self._on_message, message, conversation)
        except Exception as error:
            if self._on_error:
                await call(self._on_error, error)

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

    def _span(self, action: str, id: str) -> Any:
        """A span for an action. A span has ids and a role only, and never the text of a message.

        The block gives the role of the user to the function that it gets.
        """
        return self._tracing.outcome_span(
            f"support {action}", {"dovetail.support.conversation": id}, "dovetail.support.role"
        )


def _customer_of(conversation: Conversation) -> str:
    return conversation["relationships"]["customer"]["data"]["id"]


def _time_of(conversation: Conversation) -> str:
    return conversation["attributes"]["lastMessageAt"] or conversation["attributes"]["createdAt"]


def _name_of(user: Any) -> str | None:
    name = user.get("name") if isinstance(user, dict) else getattr(user, "name", None)
    return name if isinstance(name, str) else None
