"""Comments on any record: threads, changes, deletes and resolved threads.

A comment is a ``comment`` resource in the store feed, so the members of the comment room of a
record see each one on each transport. A client writes with an HTTP request (the ``/comments``
route of ``DovetailASGI``). A mention and a reply make a notification.

::

    board = Board(server)
    app = DovetailASGI(server, comments=board)
    await board.create(target={"type": "note", "id": note_id}, author=user, body="Looks good")
"""

from __future__ import annotations

import contextlib
import copy
import re
import time
import uuid
from collections.abc import Awaitable, Callable
from typing import Any

from ._shared import Answer, answer, iso, name_of, refuse, target_of
from ._tracing import Tracing
from .server import call, user_id_of

TYPE = "comment"
ACTIONS = ("create", "edit", "delete", "resolve", "reopen")
MAX_BODY = 10_000
MAX_MENTIONS = 20
#: The most characters of a comment in a notification.
EXCERPT = 280
#: The most bytes of a request body: the longest comment in UTF-8, and the rest of the request.
MAX_REQUEST = 48 * 1024

Comment = dict[str, Any]

_ROOM = re.compile(r"comments:([^:]+):(.+)", re.DOTALL)


class CommentError(Exception):
    """A request that the comments refuse. ``status`` is the HTTP status of the answer."""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


def identifier(target: Any) -> dict[str, str]:
    """``{"type": ..., "id": ...}`` with strings. A comment needs the two."""
    ref = {"type": str(target.get("type") or ""), "id": str(target.get("id") or "")}
    if not ref["type"] or not ref["id"]:
        raise ValueError("dovetail: a comment needs a record with a type and an id")
    return ref


def room(target: Any) -> str:
    """The room of the comments of one record."""
    ref = identifier(target)
    return f"comments:{ref['type']}:{ref['id']}"


class MemoryCommentStore:
    """The comments in the memory of one process. For one process, and for tests.

    With more than one process, give each board a store that the processes share, with these
    three methods. Each method can be a coroutine function.
    """

    def __init__(self) -> None:
        self._comments: dict[str, Comment] = {}

    def get(self, id: str) -> Comment | None:
        return copy.deepcopy(self._comments.get(id))

    def save(self, comment: Comment) -> None:
        """Stores a new comment, or the new state of a comment."""
        self._comments[comment["id"]] = copy.deepcopy(comment)

    def list(self, target: dict[str, str]) -> list[Comment]:
        """The comments of a record, the oldest first."""
        found = (c for c in self._comments.values() if c["relationships"]["target"]["data"] == target)
        return [copy.deepcopy(comment) for comment in found]


class Board:
    """Keeps the comments of a Dovetail server.

    ``id``: a function that makes the id of a comment. ``can_moderate``: a function that gets
    ``(user, comment)`` and says if the user can change and delete the comment of another user
    (default: no user can). ``author_name``: a function that gives the name of a user (default:
    its ``name``). ``notify=False`` sends no notification. ``otel``: the OpenTelemetry API, an
    object with ``trace`` and ``propagate`` (default: the ``opentelemetry`` package, when the app
    has it; None for no traces).
    """

    # skillsaw-exempt CQ-PARAM: a public constructor, and each parameter is a keyword option of the board
    def __init__(
        self,
        server: Any,
        *,
        store: Any = None,
        clock: Callable[[], float] = time.time,
        id: Callable[[], str] | None = None,
        can_moderate: Callable[[Any, Comment], Any] | None = None,
        author_name: Callable[[Any], str | None] | None = None,
        notify: bool = True,
        otel: Any = "default",
    ) -> None:
        self.server = server
        self._store = store or MemoryCommentStore()
        self._clock = clock
        self._make_id = id or (lambda: str(uuid.uuid4()))
        self._can_moderate = can_moderate
        self._author_name = author_name or name_of
        self._notify = notify
        self._tracing = Tracing(otel)
        self._stop = server.snapshot(self._snapshot)

    # skillsaw-exempt CQ-PARAM: a public method, and the parameters are the fields of a comment
    async def create(
        self,
        *,
        target: Any,
        author: Any,
        body: str,
        parent_id: str | None = None,
        mentions: Any = (),
        id: str | None = None,
    ) -> Comment:
        """Writes a comment, sends it to the comment room of the record and notifies.

        ``parent_id``: the comment that this one answers. ``mentions``: the ids of the users that
        it mentions.
        """
        id = id or self._make_id()
        ref = identifier(target)
        with self._span("create", id) as set_target:
            set_target(_label(ref))
            text = self._body(body)
            root = await self._root(parent_id, ref)
            comment: Comment = {
                "type": TYPE,
                "id": id,
                "attributes": {
                    "body": text,
                    "createdAt": self._now(),
                    "editedAt": None,
                    "deletedAt": None,
                    "resolvedAt": None,
                    "authorName": self._author_name(author),
                    "mentions": _mentioned(mentions, author),
                    "traceparent": self._tracing.active(),
                },
                "relationships": {
                    "author": {"data": {"type": "user", "id": user_id_of(author)}},
                    "target": {"data": ref},
                    "parent": {"data": {"type": TYPE, "id": root["id"]} if root else None},
                },
            }
            await self._put(comment)
            await self._notify_of(comment, root)
            return comment

    async def edit(self, id: str, user: Any, body: str) -> Comment:
        """Changes the body. Only the author can, or a moderator."""

        async def apply(comment: Comment) -> None:
            await self._own(comment, user)
            if comment["attributes"]["deletedAt"]:
                raise CommentError(422, "The comment is deleted")
            comment["attributes"].update(body=self._body(body), editedAt=self._now())

        return await self._change("edit", id, apply)

    async def remove(self, id: str, user: Any) -> Comment:
        """Deletes a comment: its body goes, and it keeps its place in the thread."""

        async def apply(comment: Comment) -> None:
            await self._own(comment, user)
            attributes = comment["attributes"]
            attributes.update(body="", mentions=[], deletedAt=attributes["deletedAt"] or self._now())

        return await self._change("delete", id, apply)

    async def resolve(self, id: str, user: Any = None) -> Comment:
        """Resolves the thread of a first comment."""
        return await self._resolved("resolve", id)

    async def reopen(self, id: str, user: Any = None) -> Comment:
        """Opens a resolved thread again."""
        return await self._resolved("reopen", id)

    async def list(self, target: Any) -> list[Comment]:
        """The comments of a record, the oldest first."""
        return list(await call(self._store.list, identifier(target)))

    async def find(self, id: str) -> Comment:
        """The comment with this id. Raises a 404 ``CommentError`` when there is none."""
        comment = await call(self._store.get, id)
        if comment is None:
            raise CommentError(404, "There is no such comment")
        return comment

    async def handle(self, method: str, authorization: str, body: bytes) -> Answer:
        """One request of the HTTP endpoint. Gives the status and the JSON:API body.

        ``POST`` with ``{"action", ...}`` and ``Authorization: Bearer <token>``. ``create`` takes
        ``target``, ``body``, and the optional ``parentId`` and ``mentions``. ``edit`` takes ``id``
        and ``body``. ``delete``, ``resolve`` and ``reopen`` take ``id``. The user must be able to
        write to the comment room of the record.
        """
        request = (method, authorization, body)
        return await answer(self.server, request, self._answer, actions=ACTIONS, most=MAX_REQUEST)

    def stop(self) -> None:
        """Removes the snapshot provider."""
        self._stop()

    async def _answer(self, user: Any, asked: dict[str, Any]) -> Answer:
        work = self._answer_create if asked["action"] == "create" else self._answer_change
        try:
            return await work(user, asked)
        except CommentError as error:
            return refuse(error.status, str(error))

    async def _answer_create(self, user: Any, asked: dict[str, Any]) -> Answer:
        target = target_of(asked)
        body, parent, mentions = asked.get("body"), asked.get("parentId"), asked.get("mentions")
        if target is None or not isinstance(body, str):
            return refuse(400)
        if not isinstance(parent, str | None) or not _is_mentions(mentions):
            return refuse(400)
        if not await self.server.allows(user, room(target), "write"):
            return refuse(403)
        created = await self.create(
            target=target, author=user, body=body, parent_id=parent, mentions=mentions or ()
        )
        return 200, {"data": created}

    async def _answer_change(self, user: Any, asked: dict[str, Any]) -> Answer:
        id, body, action = asked.get("id"), asked.get("body"), asked["action"]
        if not isinstance(id, str) or (action == "edit" and not isinstance(body, str)):
            return refuse(400)
        comment = await self.find(id)
        if not await self.server.allows(user, room(comment["relationships"]["target"]["data"]), "write"):
            return refuse(403)
        if action == "edit":
            return 200, {"data": await self.edit(id, user, str(body))}
        change = {"delete": self.remove, "resolve": self.resolve, "reopen": self.reopen}[action]
        return 200, {"data": await change(id, user)}

    def _now(self) -> str:
        return iso(self._clock())

    def _body(self, text: str) -> str:
        body = str(text).strip()
        if not body:
            raise CommentError(422, "The comment is empty")
        if len(body) > MAX_BODY:
            raise CommentError(422, f"The comment has more than {MAX_BODY} characters")
        return body

    async def _root(self, parent_id: str | None, target: dict[str, str]) -> Comment | None:
        """The first comment of the thread of a parent.

        A thread has one level: a reply to a reply goes to the first comment.
        """
        if parent_id is None:
            return None
        parent = await call(self._store.get, parent_id)
        if parent is None or parent["relationships"]["target"]["data"] != target:
            raise CommentError(422, "The parent is not a comment of this record")
        first = parent["relationships"]["parent"]["data"]
        return await call(self._store.get, first["id"]) if first else parent

    async def _own(self, comment: Comment, user: Any) -> None:
        if comment["relationships"]["author"]["data"]["id"] == user_id_of(user):
            return
        if self._can_moderate and (await call(self._can_moderate, user, comment)) is True:
            return
        raise CommentError(403, "Only the author can change this comment")

    async def _resolved(self, action: str, id: str) -> Comment:
        async def apply(comment: Comment) -> None:
            if comment["relationships"]["parent"]["data"]:
                raise CommentError(422, "Only the first comment of a thread can be resolved")
            comment["attributes"]["resolvedAt"] = self._now() if action == "resolve" else None

        return await self._change(action, id, apply)

    async def _change(self, action: str, id: str, apply: Callable[[Comment], Awaitable[None]]) -> Comment:
        """Changes a comment that is there, in a span."""
        with self._span(action, id) as set_target:
            comment = await self.find(id)
            set_target(_label(comment["relationships"]["target"]["data"]))
            await apply(comment)
            return await self._put(comment)

    async def _put(self, comment: Comment) -> Comment:
        """Stores the new state of a comment and sends it to the room of its record."""
        await call(self._store.save, comment)
        # A copy, because the feed log of the server keeps the document.
        document = {"data": copy.deepcopy(comment)}
        await self.server.publish(room(comment["relationships"]["target"]["data"]), document)
        return comment

    async def _notify_of(self, comment: Comment, root: Comment | None) -> None:
        if not self._notify:
            return
        attributes = comment["attributes"]
        for user, verb in _notified(comment, root):
            # A notification that fails does not undo the comment.
            with contextlib.suppress(Exception):
                await self.server.notify(
                    user,
                    verb=verb,
                    actor=comment["relationships"]["author"]["data"],
                    target=comment["relationships"]["target"]["data"],
                    attributes={
                        "body": attributes["body"][:EXCERPT],
                        "commentId": comment["id"],
                        "actorName": attributes["authorName"],
                    },
                )

    async def _snapshot(self, name: str, user: Any) -> list[dict[str, Any]] | None:
        match = _ROOM.fullmatch(name)
        if not match:
            return None
        found = await call(self._store.list, {"type": match[1], "id": match[2]})
        return [{"data": list(found)}] if found else None

    def _span(self, action: str, id: str) -> Any:
        """A span for an action. A span has ids only, and never the body of a comment.

        The block gives the record of the comment to the function that it gets.
        """
        return self._tracing.outcome_span(
            f"comment {action}", {"dovetail.comment.id": id}, "dovetail.comment.target"
        )


def _label(target: dict[str, str]) -> str:
    """The record of a comment, for its span."""
    return f"{target['type']}:{target['id']}"


def _mentioned(mentions: Any, author: Any) -> list[str]:
    """The users that a comment mentions: each one once, and not the author."""
    author_id = user_id_of(author)
    unique = dict.fromkeys(str(user) for user in mentions)
    return [user for user in unique if user != author_id][:MAX_MENTIONS]


def _is_mentions(value: Any) -> bool:
    """True for the mentions of a request: a list of ids, or None."""
    return value is None or (isinstance(value, list) and all(isinstance(user, str) for user in value))


def _notified(comment: Comment, root: Comment | None) -> list[tuple[str, str]]:
    """The users that get a notification of a new comment, each one with the verb."""
    mentions = comment["attributes"]["mentions"]
    sends = [(user, "mentioned") for user in mentions]
    first = root["relationships"]["author"]["data"]["id"] if root else None
    known = (None, "", comment["relationships"]["author"]["data"]["id"], *mentions)
    return sends if first in known else [*sends, (first, "replied")]
