"""The Dovetail server: sessions, rooms, the store feed, the doc relay, awareness and notifications.

The same rules as @dovetail-ts/server and the ``dovetail`` gem (docs/protocol.md, ADR 0012). The
server runs on asyncio. Each hook and each store method can be a plain function or a coroutine
function.
"""

from __future__ import annotations

import asyncio
import base64
import datetime
import inspect
import re
import time
import uuid
import warnings
from collections.abc import Awaitable, Callable, Iterable
from typing import Any, Protocol

from . import protocol
from .stores import MemoryDocPersistence, MemoryFeedLog, MemoryNotificationStore, TooLarge

Message = dict[str, Any]
CURSOR = re.compile(r"\Ac\d+\Z", re.ASCII)

DEFAULT_LIMITS: dict[str, int] = {**protocol.DEFAULT_LIMITS, "max_rooms": 100}


async def call(function: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
    """Calls a hook or a store method that is a plain function or a coroutine function."""
    result = function(*args, **kwargs)
    return await result if inspect.isawaitable(result) else result


class Sink(Protocol):
    """The wire of one session. Its two methods do not block: a sink keeps the frames that wait."""

    def send_text(self, text: str) -> None: ...

    def close(self, code: int, reason: str) -> None: ...


class Refusal(Exception):
    """A refusal that goes to the client as an ``error`` message."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


class LocalFanout:
    """The members of each room in this process.

    A Django app with more than one process uses the fanout of ``dovetail_django``, so that a
    broadcast reaches the members in each process.
    """

    def __init__(self) -> None:
        self._rooms: dict[str, dict[str, Session]] = {}

    async def join(self, session: Session, room: str, ready: Callable[[], Awaitable[None]]) -> None:
        """Adds the session to the room, then calls ``ready``.

        Another fanout can call ``ready`` later, when the session gets the broadcasts of the room.
        The server sends the ack of the join in ``ready``.
        """
        self._rooms.setdefault(room, {})[session.id] = session
        await ready()

    async def leave(self, session: Session, room: str) -> None:
        members = self._rooms.get(room)
        if not members:
            return
        members.pop(session.id, None)
        if not members:
            del self._rooms[room]

    def __len__(self) -> int:
        """The rooms with members."""
        return len(self._rooms)

    async def deliver(self, room: str, message: Message, exclude: str | None = None) -> None:
        """Sends a message to each member of the room, but not to the session ``exclude``."""
        for member in list(self._rooms.get(room, {}).values()):
            if member.id != exclude:
                member.send_message(message)


class Session:
    """The server end of one connection."""

    def __init__(self, server: Server, sink: Sink) -> None:
        self._server = server
        self.sink = sink
        self.id = f"s-{uuid.uuid4()}"
        self.rooms: set[str] = set()
        self.user: Any = None
        self.version: int | None = None
        self._lock = asyncio.Lock()
        self._open = True
        # The feed messages of each room whose snapshot the server reads now. They go out after
        # the snapshot, so a change that comes during the read is not lost under the older one.
        self.held: dict[str, list[Message]] = {}

    @property
    def is_open(self) -> bool:
        return self._open

    async def receive(self, text: Any) -> None:
        """Gives one frame from the wire. The frames of one session run one at a time."""
        async with self._lock:
            if self._open:
                await self._server.handle(self, text)

    async def closed(self) -> None:
        """Tells the session that the wire closed.

        It waits for the frame in work, so a join that waits for a hook cannot add the closed
        session to a room after the leave.
        """
        async with self._lock:
            await self._end()

    def send_message(self, message: Message) -> None:
        waiting = self.held.get(message.get("room", "")) if message.get("type") == "feed" else None
        if waiting is not None:
            waiting.append(message)
        else:
            self.send_now(message)

    def send_now(self, message: Message) -> None:
        if self._open:
            self.sink.send_text(protocol.encode(message))

    async def close(self, code: int, reason: str) -> None:
        """Closes the wire and ends the session. The server calls it in the work of a frame."""
        self.sink.close(code, reason)
        await self._end()

    async def close_without_hello(self, code: int = 1008, reason: str = "no hello") -> None:
        """Closes a session that sent no ``hello`` yet. A transport calls it after its timeout."""
        async with self._lock:
            if self._open and self.version is None:
                await self.close(code, reason)

    async def _end(self) -> None:
        if not self._open:
            return
        self._open = False
        await self._server.drop(self)


class Server:
    """The Dovetail server.

    ::

        server = Server(
            authenticate=lambda token: users.get(token),  # never called with a blank token
            authorize=lambda user, room, action: True,
            handle_write=lambda write: {"ok": True},  # write: user, session, id, room, op
        )
        session = server.connect(sink)
        await session.receive(frame)
    """

    def __init__(
        self,
        *,
        authenticate: Callable[[str | None], Any] | None = None,
        authorize: Callable[[Any, str, str], Any] | None = None,
        handle_write: Callable[[dict[str, Any]], Any] | None = None,
        docs: Any = None,
        merge_updates: Callable[[list[bytes]], Any] | None = None,
        notifications: Any = None,
        limits: dict[str, int] | None = None,
        awareness_timeout: float = 30,
        clock: Callable[[], float] = time.time,
        fanout: Any = None,
        feed_log: Any = None,
        on_error: Callable[[Exception], Any] | None = None,
        on_session_end: Callable[[dict[str, Any]], Any] | None = None,
        allow_anonymous: bool = False,
        validate_update: Callable[[bytes, dict[str, Any]], Any] | None = None,
        authorize_awareness: Callable[[Any, str, dict[str, Any]], Any] | None = None,
        on_warning: Callable[[str], Any] | None = None,
    ) -> None:
        if authenticate and not authorize:
            text = "dovetail: the server has no authorize hook, so each user can join and write each room."
            (on_warning or (lambda message: warnings.warn(message, stacklevel=3)))(text)
        self._authenticate = authenticate
        self._allow_anonymous = allow_anonymous
        self._authorize = authorize
        self._handle_write = handle_write
        self._docs = docs if docs is not None else MemoryDocPersistence()
        self._merge_updates = merge_updates
        self.notifications = notifications if notifications is not None else MemoryNotificationStore()
        self.limits = {**DEFAULT_LIMITS, **(limits or {})}
        self._awareness_timeout = awareness_timeout
        self._clock = clock
        self._fanout = fanout if fanout is not None else LocalFanout()
        self._feed_log = feed_log if feed_log is not None else MemoryFeedLog()
        self._on_error = on_error
        self._on_session_end = on_session_end
        self._validate_update = validate_update
        self._authorize_awareness = authorize_awareness
        self._awareness: dict[str, dict[str, tuple[dict[str, Any], float]]] = {}
        self._sessions = 0
        self._snapshots: list[Callable[[str, Any], Any]] = []
        self._guards: list[Callable[[Any, str, str], Any]] = []

    def connect(self, sink: Sink) -> Session:
        """Serves one connection."""
        self._sessions += 1
        return Session(self, sink)

    @property
    def connections(self) -> int:
        """The open sessions of this process."""
        return self._sessions

    async def authenticate(self, token: str | None) -> Any:
        """The user of a token. None without the hook, for a token that is not valid, or on an error.

        A missing or blank token gives None before the hook, unless ``allow_anonymous``.
        """
        blank = token is None or not token.strip()
        if blank and not self._allow_anonymous:
            return None
        if not self._authenticate:
            return None
        try:
            return await call(self._authenticate, None if blank else token)
        except Exception as error:
            await self._report(error)
            return None

    def guard(self, rule: Callable[[Any, str, str], Any]) -> Callable[[], None]:
        """Adds a room guard: the rule of a module for its own rooms.

        ``rule(user, room, action)`` gives True to allow and False to refuse, and the host
        ``authorize`` hook is not asked. None is for a room that the module does not know. The
        first guard that gives True or False decides, after the rule of the per-user rooms. Thus
        a module keeps its rooms private with no code of the host. The rule can be a coroutine
        function. It gives the function that removes the guard.
        """
        self._guards.append(rule)

        def stop() -> None:
            if rule in self._guards:
                self._guards.remove(rule)

        return stop

    def snapshot(self, provider: Callable[[str, Any], Any]) -> Callable[[], None]:
        """Adds a snapshot provider: ``(room, user)`` gives the documents that are the state of the
        room now, or None. It can be a coroutine function.

        A member that joins a room with no ``since``, or that gets ``reset``, gets these documents
        in a feed after the ack. Thus a client that loads the page later sees the state that the
        room has now. It gives the function that removes the provider.
        """
        self._snapshots.append(provider)

        def remove() -> None:
            if provider in self._snapshots:
                self._snapshots.remove(provider)

        return remove

    async def publish(self, room: str, document: dict[str, Any]) -> str:
        """Sends a JSON:API document to the store feed of a room. Gives the cursor after it."""
        if not protocol.is_user_room(room) and _has_notification(document):
            raise ValueError("dovetail: a notification goes only to a per-user room")
        return await self._feed(room, [{"op": "upsert", "document": document}])

    async def remove(self, room: str, ref: dict[str, str]) -> str:
        """Sends the delete of one record to the store feed of a room. Gives the cursor after it."""
        return await self._feed(room, [{"op": "delete", "ref": ref}])

    async def notify(
        self,
        user_id: Any,
        *,
        verb: str,
        actor: dict[str, str],
        target: dict[str, str],
        id: str | None = None,
        attributes: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Makes a notification for a user, stores it and sends it to the per-user room (ADR 0009)."""
        notification = {
            "type": protocol.NOTIFICATION_TYPE,
            "id": id or str(uuid.uuid4()),
            "attributes": {
                **(attributes or {}),
                "verb": verb,
                "createdAt": self._now(),
                "readAt": None,
                "seenAt": None,
                "archivedAt": None,
            },
            "relationships": {"actor": {"data": actor}, "target": {"data": target}},
        }
        room = protocol.user_room(str(user_id))
        self._check(room, [{"op": "upsert", "document": {"data": notification}}])
        await call(self.notifications.add, str(user_id), notification)
        await self.publish(room, {"data": notification})
        return notification

    async def mark_read(self, user_id: Any, id: str) -> dict[str, Any] | None:
        return await self._change(user_id, id, {"readAt": self._now()})

    async def archive(self, user_id: Any, id: str) -> dict[str, Any] | None:
        return await self._change(user_id, id, {"archivedAt": self._now()})

    async def mark_all_read(self, user_id: Any) -> int:
        """Marks each unread notification as read. Gives the count that changed."""
        changed = await call(self.notifications.mark_all_read, str(user_id), self._now())
        ops = [{"op": "upsert", "document": {"data": n}} for n in changed]
        size = self.limits["max_ops"]
        for start in range(0, len(ops), size):
            await self._feed(protocol.user_room(str(user_id)), ops[start : start + size])
        return len(changed)

    async def sweep_awareness(self) -> None:
        """Removes each awareness state that is older than the timeout. Call it from time to time."""
        limit = self._clock() - self._awareness_timeout
        stale = [
            (room, session_id)
            for room, states in self._awareness.items()
            for session_id, (_, at) in states.items()
            if at < limit
        ]
        for room, session_id in stale:
            await self._clear_awareness(session_id, room)

    @property
    def awareness_rooms(self) -> int:
        """The rooms with awareness states."""
        return len(self._awareness)

    async def handle(self, session: Session, text: Any) -> None:
        """Runs one frame of a session. A session calls it."""
        message: Message = {}
        try:
            limits = {key: self.limits[key] for key in protocol.DEFAULT_LIMITS}
            result = protocol.parse(text, sender="client", limits=limits)
            if result.error:
                session.send_message(
                    {"type": "error", "code": result.error.code, "message": result.error.message[:200]}
                )
                return
            message = result.message or {}
            await self._dispatch(session, message)
        except Refusal as refusal:
            session.send_message(_error(message, refusal.code, str(refusal)))
        except Exception as error:
            await self._report(error)
            session.send_message(_error(message, "internal", "Internal error."))

    async def drop(self, session: Session) -> None:
        """Ends a session: it leaves each room. A session calls it."""
        self._sessions -= 1
        rooms = sorted(session.rooms)
        for room in rooms:
            await self._leave(session, room)
        if not self._on_session_end:
            return
        try:
            await call(self._on_session_end, {"id": session.id, "user": session.user, "rooms": rooms})
        except Exception as error:
            await self._report(error)

    async def _report(self, error: Exception) -> None:
        if not self._on_error:
            return
        try:
            await call(self._on_error, error)
        except Exception:
            # The error hook must not stop the answer to the client.
            return

    def _now(self) -> str:
        at = datetime.datetime.fromtimestamp(self._clock(), datetime.UTC)
        return at.isoformat(timespec="milliseconds").replace("+00:00", "Z")

    async def _change(self, user_id: Any, id: str, changes: dict[str, Any]) -> dict[str, Any] | None:
        changed = await call(self.notifications.update, str(user_id), id, changes)
        if changed:
            await self.publish(protocol.user_room(str(user_id)), {"data": changed})
        return changed

    def _check(self, room: str, ops: list[dict[str, Any]]) -> None:
        result = protocol.parse({"type": "feed", "room": room, "cursor": "c0", "ops": ops}, sender="server")
        if result.error:
            raise ValueError(f"dovetail: {result.error.message}")

    async def _feed(self, room: str, ops: list[dict[str, Any]], exclude: str | None = None) -> str:
        self._check(room, ops)
        cursor = await call(self._feed_log.append, room, ops)
        await self._fanout.deliver(
            room, {"type": "feed", "room": room, "cursor": cursor, "ops": ops}, exclude
        )
        return cursor

    async def allows(self, user: Any, room: str, action: str) -> bool:
        """True when ``user`` can do ``action`` (``"join"`` or ``"write"``) in ``room``.

        It is the rule of the per-user rooms, then the room guards of the modules, then the host
        ``authorize`` hook. A module with an HTTP endpoint uses it.
        """
        return await self._allowed(user, room, action)

    async def _allowed(self, user: Any, room: str, action: str) -> bool:
        if protocol.is_user_room(room) and (user is None or room != protocol.user_room(user_id_of(user))):
            return False
        for rule in list(self._guards):
            decided = await call(rule, user, room, action)
            if decided is not None:
                return decided is True
        if self._authorize is None:
            return True
        return (await call(self._authorize, user, room, action)) is True

    @staticmethod
    def _joined(session: Session, room: str) -> None:
        if room not in session.rooms:
            raise Refusal("not-joined", "Join the room first.")

    async def _writable(self, session: Session, room: str) -> None:
        """A write, a doc update and a step 2 change the room, so each one needs the write right."""
        self._joined(session, room)
        if not await self._allowed(session.user, room, "write"):
            raise Refusal("forbidden", "You cannot write to this room.")

    async def _dispatch(self, session: Session, message: Message) -> None:
        kind = message["type"]
        if kind == "hello":
            return await self._hello(session, message)
        if session.version is None:
            raise Refusal("invalid-message", "Send hello first.")
        if kind == "ping":
            session.send_message({"type": "pong", "ref": message["id"]})
        elif kind == "join":
            await self._join(session, message)
        elif kind == "leave":
            await self._leave(session, message["room"])
            session.send_message({"type": "ack", "ref": message["id"]})
        elif kind == "write":
            await self._write(session, message)
        elif kind == "doc-update":
            await self._store_update(session, message["room"], message["doc"], message["update"])
        elif kind == "doc-sync":
            if message["step"] == 2:
                await self._store_update(session, message["room"], message["doc"], message["update"])
            else:
                self._joined(session, message["room"])
                await self._sync(session, message["room"], message["doc"])
        elif kind == "awareness":
            self._joined(session, message["room"])
            state = message.get("state")
            if state is not None:
                state = await self._check_awareness(session, message["room"], state)
            await self._set_awareness(session, message["room"], state)

    async def _hello(self, session: Session, message: Message) -> None:
        if session.version is not None:
            raise Refusal("invalid-message", "Send hello once.")
        version = protocol.negotiate_version(message["versions"])
        if version is None:
            versions = ", ".join(str(v) for v in protocol.SUPPORTED_VERSIONS)
            session.send_message(
                {
                    "type": "error",
                    "code": "unsupported-version",
                    "message": f"This server speaks the versions {versions}.",
                }
            )
            return await session.close(1002, "unsupported version")
        if self._authenticate:
            user = await self.authenticate(message.get("token"))
            if user is None:
                session.send_message(
                    {"type": "error", "code": "unauthorized", "message": "The token is not valid."}
                )
                return await session.close(1008, "unauthorized")
            session.user = user
        session.version = version
        welcome: Message = {"type": "welcome", "version": version, "session": session.id}
        if session.user is not None:
            welcome["user"] = {"id": user_id_of(session.user)}
        session.send_message(welcome)

    async def _join(self, session: Session, message: Message) -> None:
        room = message["room"]
        if room not in session.rooms and len(session.rooms) >= self.limits["max_rooms"]:
            raise Refusal("rate-limited", f"A connection can join {self.limits['max_rooms']} rooms.")
        if not await self._allowed(session.user, room, "join"):
            raise Refusal("forbidden", "You cannot join this room.")
        session.rooms.add(room)

        # The ack goes out only when the session gets the broadcasts of the room, so the member
        # gets each frame after the ack.
        async def ready() -> None:
            await self._send_joined(session, room, message)

        await self._fanout.join(session, room, ready)

    async def _send_joined(self, session: Session, room: str, message: Message) -> None:
        ack: Message = {
            "type": "ack",
            "ref": message["id"],
            "cursor": await call(self._feed_log.cursor, room),
        }
        since = message.get("since")
        entries = None
        if since is not None and CURSOR.match(since):
            entries = await call(self._feed_log.since, room, int(since[1:]))
        # The log cannot give each op after ``since``: the client must load the room again.
        if since is not None and entries is None:
            ack["reset"] = True
        session.send_message(ack)
        if entries is None:
            return await self._send_snapshot(session, room, ack["cursor"])
        if not entries:
            return
        size = self.limits["max_ops"]
        for start in range(0, len(entries), size):
            chunk = entries[start : start + size]
            session.send_message(
                {"type": "feed", "room": room, "cursor": f"c{chunk[-1][0]}", "ops": [op for _, op in chunk]}
            )

    async def _send_snapshot(self, session: Session, room: str, cursor: str) -> None:
        """The state of the room now, for a member that has no cursor to replay from."""
        if not self._snapshots:
            return
        ops: list[dict[str, Any]] = []
        # A second join of the same room during the read uses the queue of the first one.
        mine = room not in session.held
        if mine:
            session.held[room] = []
        try:
            for provider in list(self._snapshots):
                try:
                    documents = await call(provider, room, session.user)
                    ops.extend({"op": "upsert", "document": document} for document in documents or [])
                except Exception as error:
                    await self._report(error)
        finally:
            waiting = session.held.pop(room, []) if mine else []
        size = self.limits["max_ops"]
        for start in range(0, len(ops), size):
            session.send_now(
                {"type": "feed", "room": room, "cursor": cursor, "ops": ops[start : start + size]}
            )
        for message in waiting:
            session.send_now(message)

    async def _leave(self, session: Session, room: str) -> None:
        await self._clear_awareness(session.id, room)
        await self._fanout.leave(session, room)
        session.rooms.discard(room)

    async def _write(self, session: Session, message: Message) -> None:
        room = message["room"]
        await self._writable(session, room)
        if protocol.is_user_room(room):
            return await self._notification_write(session, message)
        op = message["op"]
        if op["op"] == "upsert" and _has_notification(op["document"]):
            return _reject(session, message, 403, "A notification goes only to a per-user room.")
        result: dict[str, Any] = {"ok": True}
        if self._handle_write:
            write = {"user": session.user, "session": session.id, "id": message["id"], "room": room, "op": op}
            result = (await call(self._handle_write, write)) or {"ok": True}
        if not result.get("ok"):
            session.send_message(
                {
                    "type": "reject",
                    "ref": message["id"],
                    "status": result.get("status"),
                    "errors": result.get("errors"),
                }
            )
            return
        document = result.get("document")
        fed = {"op": "upsert", "document": document} if document else op
        ack: Message = {
            "type": "ack",
            "ref": message["id"],
            "cursor": await self._feed(room, [fed], exclude=session.id),
        }
        if document:
            ack["document"] = document
        session.send_message(ack)

    async def _notification_write(self, session: Session, message: Message) -> None:
        """A write to the own per-user room changes the read, seen and archived times only."""
        op = message["op"]
        data = op["document"]["data"] if op["op"] == "upsert" else None
        if not isinstance(data, dict) or data.get("type") != protocol.NOTIFICATION_TYPE:
            return _reject(session, message, 422, "A per-user room takes only notification upserts.")
        user_id = user_id_of(session.user)
        # A time goes from null to a value only once. So a queued write with old values does not
        # undo a newer change (for example, a mark read with ``archivedAt: null`` after an archive).
        stored = await call(self.notifications.get, user_id, data["id"])
        if not stored:
            return _reject(session, message, 404, "Not found")
        changes = {
            key: value
            for key, value in (data.get("attributes") or {}).items()
            if key in ("readAt", "seenAt", "archivedAt")
            and isinstance(value, str)
            and stored["attributes"].get(key) is None
        }
        changed = await call(self.notifications.update, user_id, data["id"], changes)
        if not changed:
            return _reject(session, message, 404, "Not found")
        document = {"data": changed}
        cursor = await self._feed(
            message["room"], [{"op": "upsert", "document": document}], exclude=session.id
        )
        session.send_message({"type": "ack", "ref": message["id"], "cursor": cursor, "document": document})

    async def _store_update(self, session: Session, room: str, doc: str, update: str) -> None:
        await self._writable(session, room)
        if self._validate_update and not await self._valid_update(session, room, doc, update):
            raise Refusal("invalid-message", "The update is not valid.")
        try:
            await call(self._docs.append, room, doc, update)
        except TooLarge as error:
            raise Refusal("too-large", str(error)) from error
        relay = {"type": "doc-update", "room": room, "doc": doc, "update": update, "origin": session.id}
        await self._fanout.deliver(room, relay, session.id)

    async def _valid_update(self, session: Session, room: str, doc: str, update: str) -> bool:
        context = {"user": session.user, "session": session.id, "room": room, "doc": doc}
        try:
            return (await call(self._validate_update, base64.b64decode(update), context)) is True  # type: ignore[arg-type]
        except Exception as error:
            await self._report(error)
            return False

    async def _sync(self, session: Session, room: str, doc: str) -> None:
        updates: Iterable[str] = await call(self._docs.load, room, doc)
        updates = list(updates)
        if not updates:
            updates = [""]
        elif len(updates) > 1 and self._merge_updates:
            try:
                merged = await call(self._merge_updates, [base64.b64decode(update) for update in updates])
                updates = [base64.b64encode(merged).decode("ascii")]
            except Exception as error:
                # One bad stored update must not make the doc unloadable: send them one by one.
                await self._report(error)
        for update in updates:
            session.send_message({"type": "doc-sync", "room": room, "doc": doc, "step": 2, "update": update})

    async def _check_awareness(self, session: Session, room: str, state: dict[str, Any]) -> dict[str, Any]:
        """The state to relay: the one of ``authorize_awareness``, or the state with the user id."""
        if self._authorize_awareness:
            checked = await call(self._authorize_awareness, session.user, room, state)
            if not isinstance(checked, dict):
                raise Refusal("forbidden", "You cannot send this awareness state.")
            return checked
        if session.user is None or not isinstance(state.get("user"), dict):
            return state
        # The name and the other fields are client data. Only the id comes from the server.
        return {**state, "user": {**state["user"], "id": user_id_of(session.user)}}

    async def _set_awareness(self, session: Session, room: str, state: dict[str, Any] | None) -> None:
        if state is None:
            return await self._clear_awareness(session.id, room)
        self._awareness.setdefault(room, {})[session.id] = (state, self._clock())
        relay = {"type": "awareness", "room": room, "clientId": session.id, "state": state}
        await self._fanout.deliver(room, relay, session.id)

    async def _clear_awareness(self, session_id: str, room: str) -> None:
        states = self._awareness.get(room)
        if not states or session_id not in states:
            return
        del states[session_id]
        if not states:
            del self._awareness[room]
        relay = {"type": "awareness", "room": room, "clientId": session_id, "state": None}
        await self._fanout.deliver(room, relay, session_id)


def user_id_of(user: Any) -> str:
    """The id of a user: its ``id`` attribute, or its ``"id"`` key."""
    if isinstance(user, dict):
        return str(user["id"])
    return str(user.id)


def _has_notification(document: dict[str, Any]) -> bool:
    """True when the document has a notification resource, in ``data`` or in ``included``."""
    resources: list[Any] = []
    for part in (document.get("data"), document.get("included")):
        resources.extend(part if isinstance(part, list) else [part])
    return any(isinstance(r, dict) and r.get("type") == protocol.NOTIFICATION_TYPE for r in resources)


def _error(message: Message, code: str, text: str) -> Message:
    error: Message = {"type": "error", "code": code, "message": text}
    if "id" in message:
        error["ref"] = message["id"]
    return error


def _reject(session: Session, message: Message, status: int, title: str) -> None:
    session.send_message(
        {
            "type": "reject",
            "ref": message["id"],
            "status": status,
            "errors": [{"status": str(status), "title": title}],
        }
    )
