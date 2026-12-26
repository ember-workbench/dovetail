"""Comments on any record for Django: threads, changes, deletes and resolved threads.

::

    from dovetail_django import comments

    comments.create(invoice, request.user, "Is this paid?", mentions=[str(owner.pk)])

The browser writes at ``POST /dovetail/comments`` (the ASGI app of ``dovetail_django.asgi``
serves it). The comments are in the table ``dovetail_comments`` (``manage.py migrate``), so each
process has the same comments. A comment is a ``comment`` resource in the store feed, so the
members of the comment room of a record see each one on each transport. A mention and a reply
make a notification.

The functions of this module are for sync code (a view, a Celery task, a command). Each has a
twin for async code: ``acreate``, ``aedit``, ``aremove``, ``aresolve``, ``areopen`` and ``alist``.
"""

from __future__ import annotations

import builtins
from typing import Any

from dovetail_sync.comments import ACTIONS, MAX_BODY, TYPE, Board, CommentError
from dovetail_sync.comments import room as _room

from . import state
from .broadcast import identifier

__all__ = [
    "ACTIONS",
    "MAX_BODY",
    "TYPE",
    "CommentError",
    "ModelCommentStore",
    "acreate",
    "aedit",
    "alist",
    "aremove",
    "areopen",
    "aresolve",
    "board",
    "create",
    "edit",
    "list",
    "remove",
    "reopen",
    "resolve",
    "room",
]

Comment = dict[str, Any]

_SYNC = "dovetail: this function is for sync code. In async code, use its twin with the `a` prefix."


class ModelCommentStore:
    """The comments in the table ``dovetail_comments``, so each process has the same comments.

    It has the methods of ``dovetail_sync.comments.MemoryCommentStore``, as coroutines.
    """

    async def get(self, id: str) -> Comment | None:
        from .models import RecordComment

        row = await RecordComment.objects.filter(uid=id).afirst()
        return row.payload if row else None

    async def save(self, comment: Comment) -> None:
        from .models import RecordComment

        target = comment["relationships"]["target"]["data"]
        await RecordComment.objects.aupdate_or_create(
            uid=comment["id"],
            defaults={"target_type": target["type"], "target_id": target["id"], "payload": comment},
        )

    async def list(self, target: dict[str, str]) -> builtins.list[Comment]:
        from .models import RecordComment

        rows = RecordComment.objects.filter(target_type=target["type"], target_id=target["id"])
        return [row.payload async for row in rows.order_by("pk")]


def room(target: Any) -> str:
    """The room of the comments of one record. A record can be a model."""
    return _room(identifier(target))


def board() -> Board:
    """The comment board of this process (``dovetail_sync.comments.Board``).

    ``DOVETAIL["COMMENTS"]`` has its options: ``STORE`` (an object, a class or a dotted path;
    default: ``ModelCommentStore``), ``MODERATE`` (a function or its dotted path:
    ``(user, comment)`` gives true when the user can change and delete the comment of another
    user), ``AUTHOR_NAME`` (a function or its dotted path: the name of a user) and ``NOTIFY``
    (false sends no notification for a mention or a reply).
    """
    built = state.built()
    if "comments" not in built:
        from .conf import _load, _object, options

        given = {key.lower(): value for key, value in (options().get("COMMENTS") or {}).items()}
        store = _object(given.pop("store", None)) or ModelCommentStore()
        arguments: dict[str, Any] = {}
        for setting, argument in (("moderate", "can_moderate"), ("author_name", "author_name")):
            hook = given.pop(setting, None)
            if hook is not None:
                arguments[argument] = _load(hook) if isinstance(hook, str) else hook
        built["comments"] = Board(state.module_server(), store=store, **arguments, **given)
    return built["comments"]


async def acreate(
    target: Any, author: Any, body: str, *, parent_id: str | None = None, mentions: Any = ()
) -> Comment:
    """Writes a comment on a record, sends it to the comment room and notifies."""
    return await board().create(
        target=identifier(target), author=author, body=body, parent_id=parent_id, mentions=mentions
    )


async def aedit(id: str, user: Any, body: str) -> Comment:
    """Changes the body. Only the author can, or a moderator."""
    return await board().edit(id, user, body)


async def aremove(id: str, user: Any) -> Comment:
    """Deletes a comment: its body goes, and it keeps its place in the thread."""
    return await board().remove(id, user)


async def aresolve(id: str, user: Any = None) -> Comment:
    """Resolves the thread of a first comment."""
    return await board().resolve(id, user)


async def areopen(id: str, user: Any = None) -> Comment:
    """Opens a resolved thread again."""
    return await board().reopen(id, user)


async def alist(target: Any) -> builtins.list[Comment]:
    """The comments of a record, the oldest first."""
    return await board().list(identifier(target))


def create(
    target: Any, author: Any, body: str, *, parent_id: str | None = None, mentions: Any = ()
) -> Comment:
    """Writes a comment on a record, sends it to the comment room and notifies."""
    return state.wait(_SYNC, acreate, target, author, body, parent_id=parent_id, mentions=mentions)


def edit(id: str, user: Any, body: str) -> Comment:
    """Changes the body. Only the author can, or a moderator."""
    return state.wait(_SYNC, aedit, id, user, body)


def remove(id: str, user: Any) -> Comment:
    """Deletes a comment: its body goes, and it keeps its place in the thread."""
    return state.wait(_SYNC, aremove, id, user)


def resolve(id: str, user: Any = None) -> Comment:
    """Resolves the thread of a first comment."""
    return state.wait(_SYNC, aresolve, id, user)


def reopen(id: str, user: Any = None) -> Comment:
    """Opens a resolved thread again."""
    return state.wait(_SYNC, areopen, id, user)


def list(target: Any) -> builtins.list[Comment]:
    """The comments of a record, the oldest first."""
    return state.wait(_SYNC, alist, target)
