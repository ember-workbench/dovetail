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
import datetime
import json
import re
import time
import uuid
from collections.abc import Awaitable, Callable, Iterator
from typing import Any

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
_TITLES = {400: "Bad request", 401: "Unauthorized", 403: "Forbidden", 405: "Method not allowed"}
_TITLES[413] = "Content too large"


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
        self._author_name = author_name or _name_of
        self._notify = notify
        self._otel = _opentelemetry() if otel == "default" else otel
        self._stop = server.snapshot(self._snapshot)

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
            set_target(ref)
            text = self._body(body)
            root = await self._root(parent_id, ref)
            author_id = user_id_of(author)
            unique = dict.fromkeys(str(user) for user in mentions)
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
                    "mentions": [user for user in unique if user != author_id][:MAX_MENTIONS],
                    "traceparent": self._active_trace(),
                },
                "relationships": {
                    "author": {"data": {"type": "user", "id": author_id}},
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

    async def handle(self, method: str, authorization: str, body: bytes) -> tuple[int, dict[str, Any]]:
        """One request of the HTTP endpoint. Gives the status and the JSON:API body.

        ``POST`` with ``{"action", ...}`` and ``Authorization: Bearer <token>``. ``create`` takes
        ``target``, ``body``, and the optional ``parentId`` and ``mentions``. ``edit`` takes ``id``
        and ``body``. ``delete``, ``resolve`` and ``reopen`` take ``id``. The user must be able to
        write to the comment room of the record.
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
        if not isinstance(asked, dict) or asked.get("action") not in ACTIONS:
            return _refuse(400)
        try:
            if asked["action"] == "create":
                return await self._handle_create(user, asked)
            return await self._handle_change(user, asked)
        except CommentError as error:
            return _refuse(error.status, str(error))

    def stop(self) -> None:
        """Removes the snapshot provider."""
        self._stop()

    async def _handle_create(self, user: Any, asked: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        target = _target_of(asked.get("target"))
        body, parent, mentions = asked.get("body"), asked.get("parentId"), asked.get("mentions")
        valid = (
            target is not None
            and isinstance(body, str)
            and (parent is None or isinstance(parent, str))
            and (
                mentions is None or (isinstance(mentions, list) and all(isinstance(m, str) for m in mentions))
            )
        )
        if not valid or target is None or not isinstance(body, str):
            return _refuse(400)
        if not await self.server.allows(user, room(target), "write"):
            return _refuse(403)
        created = await self.create(
            target=target, author=user, body=body, parent_id=parent, mentions=mentions or ()
        )
        return 200, {"data": created}

    async def _handle_change(self, user: Any, asked: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        id, body, action = asked.get("id"), asked.get("body"), asked["action"]
        if not isinstance(id, str) or (action == "edit" and not isinstance(body, str)):
            return _refuse(400)
        comment = await self.find(id)
        if not await self.server.allows(user, room(comment["relationships"]["target"]["data"]), "write"):
            return _refuse(403)
        if action == "edit":
            changed = await self.edit(id, user, str(body))
        elif action == "delete":
            changed = await self.remove(id, user)
        elif action == "resolve":
            changed = await self.resolve(id, user)
        else:
            changed = await self.reopen(id, user)
        return 200, {"data": changed}

    def _now(self) -> str:
        at = datetime.datetime.fromtimestamp(self._clock(), datetime.UTC)
        return at.isoformat(timespec="milliseconds").replace("+00:00", "Z")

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
            set_target(comment["relationships"]["target"]["data"])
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
        author = comment["relationships"]["author"]["data"]
        attributes = comment["attributes"]
        mentions = attributes["mentions"]
        sends = [(user, "mentioned") for user in mentions]
        first = root["relationships"]["author"]["data"]["id"] if root else None
        if first and first != author["id"] and first not in mentions:
            sends.append((first, "replied"))
        for user, verb in sends:
            # A notification that fails does not undo the comment.
            with contextlib.suppress(Exception):
                await self.server.notify(
                    user,
                    verb=verb,
                    actor=author,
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

    @contextlib.contextmanager
    def _span(self, action: str, id: str) -> Iterator[Callable[[dict[str, str]], None]]:
        """A span for an action. A span has ids only, and never the body of a comment."""
        if not self._otel:
            yield lambda target: None
            return
        tracer = self._otel.trace.get_tracer("dovetail")
        # The span records an error that goes through it, and sets its status.
        with tracer.start_as_current_span(
            f"comment {action}", attributes={"dovetail.comment.id": id}
        ) as span:
            yield lambda target: span.set_attribute(
                "dovetail.comment.target", f"{target['type']}:{target['id']}"
            )

    def _active_trace(self) -> str | None:
        if not self._otel:
            return None
        carrier: dict[str, str] = {}
        self._otel.propagate.inject(carrier)
        return carrier.get("traceparent")


def _name_of(user: Any) -> str | None:
    name = user.get("name") if isinstance(user, dict) else getattr(user, "name", None)
    return None if name is None else str(name)


def _target_of(value: Any) -> dict[str, str] | None:
    """The target of a body, or None when it is not valid. A type has no colon, so the room is clear."""
    if not isinstance(value, dict):
        return None
    type, id = value.get("type"), value.get("id")
    if not isinstance(type, str) or not isinstance(id, str) or not type or not id:
        return None
    if ":" in type or len(type) + len(id) > 512:
        return None
    return {"type": type, "id": id}


def _refuse(status: int, title: str | None = None) -> tuple[int, dict[str, Any]]:
    return status, {"errors": [{"status": str(status), "title": title or _TITLES[status]}]}


def _opentelemetry() -> Any:
    try:
        from opentelemetry import propagate, trace
    except ImportError:
        return None
    import types

    return types.SimpleNamespace(propagate=propagate, trace=trace)
