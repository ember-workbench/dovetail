"""Support chat for Django: a customer talks with the support agents of the app.

::

    # settings.py
    DOVETAIL = {..., "SUPPORT": {"IS_AGENT": lambda user: user.is_staff}}

    from dovetail_django import support

    support.start(request.user, "My export is empty")

The browser writes at ``POST /dovetail/support`` (the ASGI app of ``dovetail_django.asgi`` serves
it). The conversations are in the table ``dovetail_support_conversations`` and the messages in
the table ``dovetail_support_messages`` (``manage.py migrate``), so each process has the same
conversations. A conversation and its messages are resources in the store feed. The customer
reads them in the own per-user room, and the agents read them in the rooms ``support-inbox`` and
``support:<id>``. Only an agent can join these rooms, and no user can write to them.

The support chat is there only with the ``DOVETAIL["SUPPORT"]`` entry. Without the entry, the
app has no support route, and the rooms with the names of the support chat are rooms of the app.

The functions of this module are for sync code (a view, a Celery task, a command). Each has a
twin for async code: ``astart``, ``asend``, ``aclose``, ``areopen``, ``aassign``, ``aread``,
``aconversation`` and ``amessages``.
"""

from __future__ import annotations

import builtins
import datetime
from typing import Any

from django.core.exceptions import ImproperlyConfigured
from dovetail_sync.support import (
    ACTIONS,
    CONVERSATION_TYPE,
    INBOX_ROOM,
    MAX_BODY,
    MAX_SUBJECT,
    MESSAGE_TYPE,
    SELF,
    Desk,
    SupportError,
    is_support_room,
    room,
)

from . import state

__all__ = [
    "ACTIONS",
    "CONVERSATION_TYPE",
    "INBOX_ROOM",
    "MAX_BODY",
    "MAX_SUBJECT",
    "MESSAGE_TYPE",
    "ModelSupportStore",
    "SupportError",
    "aassign",
    "aclose",
    "aconversation",
    "amessages",
    "aread",
    "areopen",
    "asend",
    "assign",
    "astart",
    "close",
    "conversation",
    "desk",
    "is_support_room",
    "messages",
    "read",
    "reopen",
    "room",
    "send",
    "start",
]

Conversation = dict[str, Any]
Message = dict[str, Any]

_SYNC = "dovetail: this function is for sync code. In async code, use its twin with the `a` prefix."
#: The settings that are hooks: a sync hook runs in a thread, so it can use the ORM.
_HOOKS = ("is_agent", "on_message", "on_error")


class ModelSupportStore:
    """The conversations in the database, so each process has the same conversations.

    It has the methods of ``dovetail_sync.support.MemorySupportStore``, as coroutines.
    """

    async def conversation(self, id: str) -> Conversation | None:
        from .models import SupportConversation

        row = await SupportConversation.objects.filter(uid=id).afirst()
        return row.payload if row else None

    async def save_conversation(self, conversation: Conversation) -> None:
        from .models import SupportConversation

        attributes = conversation["attributes"]
        at = attributes.get("lastMessageAt") or attributes["createdAt"]
        await SupportConversation.objects.aupdate_or_create(
            uid=conversation["id"],
            defaults={
                "customer_id": conversation["relationships"]["customer"]["data"]["id"],
                "state": attributes["state"],
                "last_message_at": datetime.datetime.fromisoformat(at),
                "payload": conversation,
            },
        )

    async def latest(self, customer_id: str) -> Conversation | None:
        from .models import SupportConversation

        row = await SupportConversation.objects.filter(customer_id=customer_id).order_by("-pk").afirst()
        return row.payload if row else None

    async def inbox(self, limit: int) -> builtins.list[Conversation]:
        from .models import SupportConversation

        rows = SupportConversation.objects.order_by("-last_message_at", "-pk")[: max(limit, 0)]
        return [row.payload async for row in rows]

    async def add_message(self, message: Message) -> None:
        from .models import SupportMessage

        await SupportMessage.objects.acreate(
            uid=message["id"],
            conversation_uid=message["relationships"]["conversation"]["data"]["id"],
            payload=message,
        )

    async def messages(self, conversation_id: str, limit: int) -> builtins.list[Message]:
        from .models import SupportMessage

        rows = SupportMessage.objects.filter(conversation_uid=conversation_id).order_by("-pk")
        last = [row.payload async for row in rows[: max(limit, 0)]]
        return last[::-1]


def desk() -> Desk:
    """The support chat of this process (``dovetail_sync.support.Desk``).

    ``DOVETAIL["SUPPORT"]`` has its options: ``IS_AGENT`` (a function or its dotted path: it gets
    a user and gives true for a support agent; default: no user is an agent), ``STORE`` (an
    object, a class or a dotted path; default: ``ModelSupportStore``), ``ON_MESSAGE`` (a function
    or its dotted path: it gets ``(message, conversation)`` for each message of a customer or of
    an agent, as to send an email), ``ON_ERROR`` (it gets an error of ``ON_MESSAGE``), ``NAME_OF``
    (the name of a user), ``HISTORY`` and ``INBOX_SIZE``. The server of the settings makes the
    desk when it starts, so the rooms of the agents are private from the first connection.
    """
    built = state.built()
    if "support" not in built:
        from .conf import _hook, _load, _object, options

        settings = options().get("SUPPORT")
        if settings is None:
            raise ImproperlyConfigured(
                'dovetail: the support chat needs the entry "SUPPORT" in settings.DOVETAIL, '
                'as {"IS_AGENT": lambda user: user.is_staff}.'
            )
        given = {key.lower(): value for key, value in settings.items()}
        arguments: dict[str, Any] = {"store": _object(given.pop("store", None)) or ModelSupportStore()}
        for setting in _HOOKS:
            hook = given.pop(setting, None)
            if hook is not None:
                arguments[setting] = _hook(hook)
        if given.get("name_of") is not None:
            arguments["name_of"] = _load(given.pop("name_of"))
        built["support"] = Desk(state.module_server(), **arguments, **given)
    return built["support"]


async def astart(customer: Any, body: str, *, subject: str | None = None) -> dict[str, Any]:
    """Starts a conversation of a customer with its first message.

    When the customer has an open conversation, the message goes into that one. Gives
    ``{"conversation": ..., "message": ...}``.
    """
    return await desk().start(customer=customer, body=body, subject=subject)


async def asend(conversation_id: str, author: Any, body: str) -> Message:
    """Adds a message of the customer or of an agent to an open conversation."""
    return await desk().send(conversation_id=conversation_id, author=author, body=body)


async def aclose(id: str, user: Any) -> Conversation:
    """Closes a conversation. The customer can, and each agent."""
    return await desk().close(id, user)


async def areopen(id: str, user: Any) -> Conversation:
    """Opens a closed conversation again."""
    return await desk().reopen(id, user)


async def aassign(id: str, agent: Any, assignee: Any = SELF) -> Conversation:
    """Gives a conversation to ``agent``, to another agent, or to no agent (None). Only an agent can."""
    return await desk().assign(id, agent, assignee)


async def aread(id: str, user: Any) -> Conversation:
    """The user read the conversation: the count of the side of the user becomes 0."""
    return await desk().read(id, user)


async def aconversation(id: str) -> Conversation | None:
    """The conversation with this id, or None."""
    return await desk().conversation(id)


async def amessages(id: str) -> builtins.list[Message]:
    """The last messages of a conversation, the oldest first."""
    return await desk().messages(id)


def start(customer: Any, body: str, *, subject: str | None = None) -> dict[str, Any]:
    """Starts a conversation of a customer with its first message."""
    return state.wait(_SYNC, astart, customer, body, subject=subject)


def send(conversation_id: str, author: Any, body: str) -> Message:
    """Adds a message of the customer or of an agent to an open conversation."""
    return state.wait(_SYNC, asend, conversation_id, author, body)


def close(id: str, user: Any) -> Conversation:
    """Closes a conversation. The customer can, and each agent."""
    return state.wait(_SYNC, aclose, id, user)


def reopen(id: str, user: Any) -> Conversation:
    """Opens a closed conversation again."""
    return state.wait(_SYNC, areopen, id, user)


def assign(id: str, agent: Any, assignee: Any = SELF) -> Conversation:
    """Gives a conversation to ``agent``, to another agent, or to no agent (None). Only an agent can."""
    return state.wait(_SYNC, aassign, id, agent, assignee)


def read(id: str, user: Any) -> Conversation:
    """The user read the conversation: the count of the side of the user becomes 0."""
    return state.wait(_SYNC, aread, id, user)


def conversation(id: str) -> Conversation | None:
    """The conversation with this id, or None."""
    return state.wait(_SYNC, aconversation, id)


def messages(id: str) -> builtins.list[Message]:
    """The last messages of a conversation, the oldest first."""
    return state.wait(_SYNC, amessages, id)
