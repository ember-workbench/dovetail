"""The Dovetail server: sessions, rooms, the store feed, the doc relay, awareness and notifications.

The same rules as @dovetail-ts/server (docs/protocol.md, ADR 0012), ported from the `dovetail`
gem. The server uses asyncio. A hook or a store method can be a plain function or an
`async def` function::

    server = Server(
        authenticate=lambda token: find_user(token),   # never called with a blank token
        authorize=lambda user, room, action: True,      # only True allows
        handle_write=lambda write: {"ok": True},        # write: user, session, id, room, op
    )
    session = server.connect(sink)   # sink: async send_text(text), async close(code, reason)
    await session.receive(frame)     # each frame from the wire
    await session.closed()           # when the wire closes

Use one server from one event loop.
"""

from __future__ import annotations

import asyncio
import base64
import inspect
import re
import time
import uuid
import warnings
from collections import deque
from collections.abc import Awaitable, Callable, Coroutine, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from types import MappingProxyType
from typing import Any, Protocol
from urllib.parse import parse_qsl

from . import protocol
from .stores import MemoryDocPersistence, MemoryFeedLog, MemoryNotificationStore, TooLarge

__all__ = [
    "DEFAULT_SERVER_LIMITS",
    "Fanout",
    "LocalFanout",
    "NotificationsApp",
    "Refusal",
    "Server",
    "Session",
    "Sink",
    "handle_notifications",
]

DEFAULT_SERVER_LIMITS: Mapping[str, int] = MappingProxyType(
    {**protocol.DEFAULT_LIMITS, "max_rooms": 100, "max_buffered_bytes": 8 * 1024 * 1024}
)

# The longest text of an `error` message for a frame that is not valid. A path comes from the
# client, so it has a limit.
_MAX_ERROR_TEXT = 200
_CURSOR = re.compile(r"c[0-9]+")


class Sink(Protocol):
    """The wire of one connection. A sink can have other attributes too.

    The methods are usually `async def` functions. A plain method works too.
    """

    def send_text(self, text: str) -> Awaitable[None] | None: ...

    def close(self, code: int, reason: str) -> Awaitable[None] | None: ...


class Fanout(Protocol):
    """The members of each room. `LocalFanout` keeps them in this process.

    - `join` adds the member. When the member gets the broadcasts of the room, `join` calls
      `await ready()`, and then it returns. The server sends the `ack` of the join in `ready`.
      The relays that come to the session before the `ack` wait, and go out after it.
    - `deliver` calls `send_message(message)` on each member of the room but `except_`.
    """

    async def join(self, session: Session, room: str, ready: Callable[[], Awaitable[None]]) -> None: ...

    async def leave(self, session: Session, room: str) -> None: ...

    async def deliver(self, room: str, message: Mapping[str, Any], except_: str | None = None) -> None: ...


class Refusal(Exception):
    """A refusal that goes to the client as an `error` message."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


@dataclass(frozen=True)
class _Close:
    code: int
    reason: str


async def _settle(value: Any) -> Any:
    """Waits for the value when it is awaitable."""
    while inspect.isawaitable(value):
        value = await value
    return value


def _is_async(fn: Callable[..., Any]) -> bool:
    # An object with an `async def __call__` is async too.
    return inspect.iscoroutinefunction(fn) or inspect.iscoroutinefunction(type(fn).__call__)


def _user_id(user: Any) -> str:
    value = user.get("id") if isinstance(user, Mapping) else getattr(user, "id", None)
    return "" if value is None else str(value)


def _has_notification(document: Any) -> bool:
    """True when the document has a notification resource, in `data` or in `included`."""
    if not isinstance(document, Mapping):
        return False
    resources: list[Any] = []
    for value in (document.get("data"), document.get("included")):
        resources.extend(value if isinstance(value, list) else [value])
    return any(isinstance(r, Mapping) and r.get("type") == protocol.NOTIFICATION_TYPE for r in resources)


def _warn(message: str) -> None:
    warnings.warn(message, UserWarning, stacklevel=3)


class LocalFanout:
    """The members of each room in this process.

    A Django app uses the fanout of `dovetail-django`, so that a broadcast reaches the members
    in each process.
    """

    def __init__(self) -> None:
        self._rooms: dict[str, dict[str, Session]] = {}

    async def join(self, session: Session, room: str, ready: Callable[[], Awaitable[None]]) -> None:
        """Adds the session to the room, then calls `ready`.

        Another fanout can call `ready` later, when the session gets the broadcasts of the room.
        The server sends the ack of the join in `ready`.
        """
        self._rooms.setdefault(room, {})[session.id] = session
        await ready()

    async def leave(self, session: Session, room: str) -> None:
        members = self._rooms.get(room)
        if members is None:
            return
        members.pop(session.id, None)
        if not members:
            del self._rooms[room]

    def size(self) -> int:
        """The rooms with members."""
        return len(self._rooms)

    async def deliver(self, room: str, message: Mapping[str, Any], except_: str | None = None) -> None:
        """Sends a message to each member of the room, but not to the session `except_`."""
        for member in list(self._rooms.get(room, {}).values()):
            if member.id != except_:
                member.send_message(message)


class Session:
    """The server end of one connection.

    The sink is the wire: it has `send_text(text)` and `close(code, reason)`. The frames of one
    session run one at a time, in order. The messages of one session go out through one queue,
    in order, so a relay cannot go before the `ack` of a join (ADR 0032).
    """

    def __init__(self, server: Server, sink: Sink) -> None:
        self.id = f"s-{uuid.uuid4()}"
        self.sink = sink
        self.rooms: set[str] = set()
        self.user: Any = None
        self.version: int | None = None
        self._server = server
        self._open = True
        # True when no more messages can go out: a close waits in the outbox, or the wire closed.
        self._closing = False
        self._lock = asyncio.Lock()
        # The task of the frame in work. A frame can close its own session (a bad hello).
        self._holder: asyncio.Task[Any] | None = None
        self._outbox: deque[tuple[str, int] | _Close] = deque()
        # The messages that wait for the ack of a join, or None.
        self._held: list[tuple[str, int]] | None = None
        self._buffered = 0
        self._in_flight = 0
        self._writer: asyncio.Task[None] | None = None
        self._tasks: set[asyncio.Task[Any]] = set()

    @property
    def is_open(self) -> bool:
        return self._open

    async def receive(self, text: str | bytes) -> None:
        """Gives one frame from the wire. The frames of one session run one at a time."""
        async with self._lock:
            if not self._open or self._closing:
                return
            self._holder = asyncio.current_task()
            try:
                await self._server._handle(self, text)
            finally:
                self._holder = None

    async def closed(self) -> None:
        """Tells the session that the wire closed.

        It waits for the frame in work, so a join that waits for a hook cannot add the closed
        session to a room after the leave.
        """
        if self._holder is not None and self._holder is asyncio.current_task():
            await self._end()
            return
        async with self._lock:
            self._holder = asyncio.current_task()
            try:
                await self._end()
            finally:
                self._holder = None

    def send_message(self, message: Mapping[str, Any]) -> None:
        """Encodes the message and puts it on the outbox at once. Call it from the event loop."""
        if self._open and not self._closing:
            self._queue(protocol.encode(message), hold=True)

    async def close(self, code: int, reason: str) -> None:
        """Closes the wire after the messages before the close, then ends the session."""
        if not self._closing:
            self._closing = True
            if self._held:
                self._outbox.extend(self._held)
            self._held = None
            self._outbox.append(_Close(code, reason))
            self._start_writer()
        await self.closed()

    async def flush(self) -> None:
        """Waits until the sink has each message of the outbox."""
        while self._writer is not None:
            await asyncio.shield(self._writer)

    def _send_now(self, message: Mapping[str, Any]) -> None:
        """Puts the message on the outbox before the messages that wait for the join."""
        if self._open and not self._closing:
            self._queue(protocol.encode(message), hold=False)

    def _hold(self) -> None:
        if self._held is None:
            self._held = []

    def _release(self) -> None:
        held, self._held = self._held, None
        if held:
            self._outbox.extend(held)
            self._start_writer()

    def _queue(self, text: str, *, hold: bool) -> None:
        size = len(text.encode("utf-8"))
        self._buffered += size
        if self._buffered > self._server.limits["max_buffered_bytes"]:
            self._too_slow()
            return
        if hold and self._held is not None:
            self._held.append((text, size))
            return
        self._outbox.append((text, size))
        self._start_writer()

    def _too_slow(self) -> None:
        # A client that does not read must not fill the memory of the server. The messages that
        # wait go nowhere: the client syncs again when it connects again.
        self._closing = True
        self._outbox.clear()
        self._held = None
        self._buffered = self._in_flight
        self._outbox.append(_Close(1013, "too slow"))
        self._start_writer()
        self._spawn(self.closed())

    def _start_writer(self) -> None:
        if self._writer is None:
            self._writer = asyncio.get_running_loop().create_task(self._write())

    async def _write(self) -> None:
        """The one writer of the session: it gives the outbox to the sink, in order."""
        try:
            while self._outbox:
                item = self._outbox.popleft()
                if isinstance(item, _Close):
                    self._outbox.clear()
                    await _settle(self.sink.close(item.code, item.reason))
                    break
                text, size = item
                self._in_flight = size
                try:
                    await _settle(self.sink.send_text(text))
                finally:
                    self._in_flight = 0
                    self._buffered -= size
        except Exception as error:
            # The wire failed: drop the messages that wait, and end the session.
            self._closing = True
            self._outbox.clear()
            self._held = None
            self._buffered = 0
            self._spawn(self.closed())
            await self._server._report(error)
        finally:
            self._writer = None

    def _spawn(self, work: Coroutine[Any, Any, Any]) -> None:
        task = asyncio.get_running_loop().create_task(work)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def _end(self) -> None:
        if not self._open:
            return
        self._open = False
        if not self._closing:
            # The peer closed the wire: no message can go out now.
            self._closing = True
            self._outbox.clear()
            self._held = None
            self._buffered = self._in_flight
        await self._server._drop(self)


class Server:
    """The Dovetail server. The same rules as @dovetail-ts/server (docs/protocol.md, ADR 0012).

    - `authenticate(token)` gives the user of a `hello` token, or None. The server refuses a
      missing or blank token before it calls the hook, unless `allow_anonymous`.
    - `authorize(user, room, action)` decides each join and each write. Only `True` allows.
    - `handle_write(write)` gets a dict with `user`, `session`, `id`, `room` and `op`. It gives
      `{"ok": True, "document": ...}` or `{"ok": False, "status": 422, "errors": [...]}`.
    - `validate_update(data, context)` checks each doc update (bytes) before the store.
    - `merge_updates(updates)` merges the stored updates (bytes) of a doc for a sync.
    - `authorize_awareness(user, room, state)` gives the awareness state to relay, or False.
    - `run_sync(fn, *args, **kwargs)` calls a plain hook or store method. Default: call it inline.
    - `clock()` gives the time in seconds, as `time.time`.
    """

    DEFAULT_LIMITS = DEFAULT_SERVER_LIMITS

    def __init__(
        self,
        *,
        authenticate: Callable[..., Any] | None = None,
        authorize: Callable[..., Any] | None = None,
        handle_write: Callable[..., Any] | None = None,
        docs: Any = None,
        merge_updates: Callable[..., Any] | None = None,
        notifications: Any = None,
        limits: Mapping[str, int] | None = None,
        awareness_timeout: float = 30,
        clock: Callable[[], float] = time.time,
        fanout: Fanout | None = None,
        feed_log: Any = None,
        on_error: Callable[..., Any] | None = None,
        on_session_end: Callable[..., Any] | None = None,
        allow_anonymous: bool = False,
        validate_update: Callable[..., Any] | None = None,
        authorize_awareness: Callable[..., Any] | None = None,
        on_warning: Callable[[str], Any] | None = None,
        run_sync: Callable[..., Any] | None = None,
    ) -> None:
        if authenticate is not None and authorize is None:
            (on_warning or _warn)(
                "dovetail: the server has no authorize hook, so each user can join and write each room."
            )
        self._authenticate = authenticate
        self._authorize = authorize
        self._handle_write = handle_write
        self._docs: Any = docs if docs is not None else MemoryDocPersistence()
        self._merge_updates = merge_updates
        self.notifications: Any = notifications if notifications is not None else MemoryNotificationStore()
        self.limits: dict[str, int] = {**DEFAULT_SERVER_LIMITS, **(limits or {})}
        self._parse_limits = {key: self.limits[key] for key in protocol.DEFAULT_LIMITS}
        self._awareness_timeout = awareness_timeout
        self._clock = clock
        self._fanout: Fanout = fanout if fanout is not None else LocalFanout()
        self._feed_log: Any = feed_log if feed_log is not None else MemoryFeedLog()
        self._on_error = on_error
        self._on_session_end = on_session_end
        self._allow_anonymous = allow_anonymous
        self._validate_update = validate_update
        self._authorize_awareness = authorize_awareness
        self._run_sync = run_sync
        self._awareness: dict[str, dict[str, tuple[dict[str, Any], float]]] = {}
        self._sweeper: asyncio.Task[None] | None = None

    def connect(self, sink: Sink) -> Session:
        """Serves one connection."""
        return Session(self, sink)

    async def authenticate(self, token: str | None) -> Any:
        """The user of a token.

        None without the hook, for a token that is not valid, or on an error. A missing or blank
        token gives None before the hook, unless `allow_anonymous`.
        """
        blank = token is None or (isinstance(token, str) and token.strip() == "")
        if blank and not self._allow_anonymous:
            return None
        if self._authenticate is None:
            return None
        try:
            return await self._call(self._authenticate, None if blank else token)
        except Exception as error:
            await self._report(error)
            return None

    async def publish(self, room: str, document: Mapping[str, Any]) -> str:
        """Sends a JSON:API document to the store feed of a room. Gives the cursor after it."""
        if not protocol.is_user_room(room) and _has_notification(document):
            raise ValueError("dovetail: a notification goes only to a per-user room")
        return await self._feed(room, [{"op": "upsert", "document": document}])

    async def remove(self, room: str, ref: Mapping[str, Any]) -> str:
        """Sends the delete of one record to the store feed of a room. Gives the cursor after it."""
        return await self._feed(room, [{"op": "delete", "ref": ref}])

    async def notify(
        self,
        user_id: str,
        *,
        verb: str,
        actor: Mapping[str, Any],
        target: Mapping[str, Any],
        id: str | None = None,
        attributes: Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Makes a notification for a user, stores it and sends it to the per-user room (ADR 0009)."""
        notification: dict[str, Any] = {
            "type": protocol.NOTIFICATION_TYPE,
            "id": id or str(uuid.uuid4()),
            "attributes": {
                **{str(key): value for key, value in (attributes or {}).items()},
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
        await self._call(self.notifications.add, str(user_id), notification)
        await self.publish(room, {"data": notification})
        return notification

    async def mark_read(self, user_id: str, id: str) -> dict[str, Any] | None:
        return await self._change(user_id, id, {"readAt": self._now()})

    async def archive(self, user_id: str, id: str) -> dict[str, Any] | None:
        return await self._change(user_id, id, {"archivedAt": self._now()})

    async def mark_all_read(self, user_id: str) -> int:
        """Marks each unread notification as read. Gives the count that changed."""
        changed = list(await self._call(self.notifications.mark_all_read, str(user_id), self._now()))
        ops = [{"op": "upsert", "document": {"data": n}} for n in changed]
        step = self.limits["max_ops"]
        for start in range(0, len(ops), step):
            await self._feed(protocol.user_room(str(user_id)), ops[start : start + step])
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

    def start_awareness_sweep(self, every: float = 5) -> asyncio.Task[None]:
        """Starts the one awareness sweep task of the server, and gives it.

        The task calls `sweep_awareness` each `every` seconds. A second call gives the same task.
        """
        if self._sweeper is None or self._sweeper.done():
            self._sweeper = asyncio.get_running_loop().create_task(self._sweep_every(every))
        return self._sweeper

    async def stop_awareness_sweep(self) -> None:
        """Stops the awareness sweep task."""
        task, self._sweeper = self._sweeper, None
        if task is not None:
            task.cancel()
            await asyncio.wait({task})

    def awareness_rooms(self) -> int:
        """The rooms with awareness states."""
        return len(self._awareness)

    async def _sweep_every(self, every: float) -> None:
        while True:
            await asyncio.sleep(every)
            try:
                await self.sweep_awareness()
            except Exception as error:
                await self._report(error)

    async def _call(self, fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
        """Calls a hook or a store method: an async one directly, a plain one through `run_sync`."""
        if _is_async(fn) or self._run_sync is None:
            result = fn(*args, **kwargs)
        else:
            result = self._run_sync(fn, *args, **kwargs)
        return await _settle(result)

    async def _report(self, error: BaseException) -> None:
        if self._on_error is not None:
            await self._call(self._on_error, error)

    async def _handle(self, session: Session, text: str | bytes) -> None:
        message: dict[str, Any] = {}
        try:
            result = protocol.parse(text, from_="client", limits=self._parse_limits)
            if result.message is None:
                error = result.error or {"code": "invalid-message", "message": "the message is not valid"}
                session.send_message(
                    {"type": "error", "code": error["code"], "message": error["message"][:_MAX_ERROR_TEXT]}
                )
                return
            message = result.message
            await self._dispatch(session, message)
        except Refusal as refusal:
            session.send_message(self._error(message, refusal.code, str(refusal)))
        except Exception as error:
            await self._report(error)
            session.send_message(self._error(message, "internal", "Internal error."))

    async def _drop(self, session: Session) -> None:
        rooms = sorted(session.rooms)
        for room in rooms:
            await self._leave(session, room)
        if self._on_session_end is None:
            return
        try:
            await self._call(self._on_session_end, {"id": session.id, "user": session.user, "rooms": rooms})
        except Exception as error:
            await self._report(error)

    def _now(self) -> str:
        moment = datetime.fromtimestamp(self._clock(), tz=UTC)
        return f"{moment:%Y-%m-%dT%H:%M:%S}.{moment.microsecond // 1000:03d}Z"

    def _error(self, message: Mapping[str, Any], code: str, text: str) -> dict[str, Any]:
        error: dict[str, Any] = {"type": "error", "code": code, "message": text}
        if "id" in message:
            error["ref"] = message["id"]
        return error

    async def _change(self, user_id: str, id: str, changes: dict[str, Any]) -> dict[str, Any] | None:
        changed = await self._call(self.notifications.update, str(user_id), id, changes)
        if changed is not None:
            await self.publish(protocol.user_room(str(user_id)), {"data": changed})
        return changed

    def _check(self, room: str, ops: list[Any]) -> None:
        result = protocol.parse({"type": "feed", "room": room, "cursor": "c0", "ops": ops}, from_="server")
        if result.error is not None:
            raise ValueError(f"dovetail: {result.error['message']}")

    async def _feed(self, room: str, ops: list[Any], except_: str | None = None) -> str:
        self._check(room, ops)
        cursor: str = await self._call(self._feed_log.append, room, ops)
        message = {"type": "feed", "room": room, "cursor": cursor, "ops": ops}
        await self._call(self._fanout.deliver, room, message, except_=except_)
        return cursor

    async def _allowed(self, user: Any, room: str, action: str) -> bool:
        if protocol.is_user_room(room) and (user is None or room != protocol.user_room(_user_id(user))):
            return False
        return self._authorize is None or (await self._call(self._authorize, user, room, action)) is True

    def _check_joined(self, session: Session, room: str) -> None:
        if room not in session.rooms:
            raise Refusal("not-joined", "Join the room first.")

    async def _writable(self, session: Session, room: str) -> None:
        """A write, a doc update and a step 2 change the room, so each one needs the write right."""
        self._check_joined(session, room)
        if not await self._allowed(session.user, room, "write"):
            raise Refusal("forbidden", "You cannot write to this room.")

    async def _dispatch(self, session: Session, message: dict[str, Any]) -> None:
        kind = message["type"]
        if kind == "hello":
            await self._hello(session, message)
            return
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
                self._check_joined(session, message["room"])
                await self._sync(session, message["room"], message["doc"])
        elif kind == "awareness":
            room = message["room"]
            self._check_joined(session, room)
            state = message.get("state")
            checked = None if state is None else await self._checked_awareness(session, room, state)
            await self._awareness_state(session, room, checked)

    async def _hello(self, session: Session, message: dict[str, Any]) -> None:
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
            await session.close(1002, "unsupported version")
            return
        if self._authenticate is not None:
            user = await self.authenticate(message.get("token"))
            if user is None or user is False:
                session.send_message(
                    {"type": "error", "code": "unauthorized", "message": "The token is not valid."}
                )
                await session.close(1008, "unauthorized")
                return
            session.user = user
        session.version = version
        welcome: dict[str, Any] = {"type": "welcome", "version": version, "session": session.id}
        if session.user is not None:
            welcome["user"] = {"id": _user_id(session.user)}
        session.send_message(welcome)

    async def _join(self, session: Session, message: dict[str, Any]) -> None:
        room = message["room"]
        if room not in session.rooms and len(session.rooms) >= self.limits["max_rooms"]:
            raise Refusal("rate-limited", f"A connection can join {self.limits['max_rooms']} rooms.")
        if not await self._allowed(session.user, room, "join"):
            raise Refusal("forbidden", "You cannot join this room.")
        session.rooms.add(room)

        async def ready() -> None:
            await self._joined(session, room, message)

        # The ack goes out only when the session gets the broadcasts of the room, so the member
        # gets each frame after the ack. A relay that comes before the ack waits in the session.
        session._hold()
        try:
            await self._call(self._fanout.join, session, room, ready)
        finally:
            session._release()

    async def _joined(self, session: Session, room: str, message: dict[str, Any]) -> None:
        ack: dict[str, Any] = {
            "type": "ack",
            "ref": message["id"],
            "cursor": await self._call(self._feed_log.cursor, room),
        }
        since = message.get("since")
        entries = None
        if since is not None and _CURSOR.fullmatch(since):
            entries = await self._call(self._feed_log.since, room, int(since[1:]))
        # The log cannot give each op after `since`: the client must load the room again (R11).
        if since is not None and entries is None:
            ack["reset"] = True
        session._send_now(ack)
        if entries is None:
            return
        entries = list(entries)
        step = self.limits["max_ops"]
        for start in range(0, len(entries), step):
            chunk = entries[start : start + step]
            session._send_now(
                {
                    "type": "feed",
                    "room": room,
                    "cursor": f"c{chunk[-1][0]}",
                    "ops": [entry[1] for entry in chunk],
                }
            )

    async def _leave(self, session: Session, room: str) -> None:
        await self._clear_awareness(session.id, room)
        await self._call(self._fanout.leave, session, room)
        session.rooms.discard(room)

    async def _write(self, session: Session, message: dict[str, Any]) -> None:
        room = message["room"]
        await self._writable(session, room)
        if protocol.is_user_room(room):
            await self._notification_write(session, message)
            return
        op = message["op"]
        if op["op"] == "upsert" and _has_notification(op["document"]):
            self._reject(session, message, 403, "A notification goes only to a per-user room.")
            return
        result: Any = None
        if self._handle_write is not None:
            write = {"user": session.user, "session": session.id, "id": message["id"], "room": room, "op": op}
            result = await self._call(self._handle_write, write)
        if result is None or result is False:
            result = {"ok": True}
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
        fed = {"op": "upsert", "document": document} if document is not None else op
        ack: dict[str, Any] = {
            "type": "ack",
            "ref": message["id"],
            "cursor": await self._feed(room, [fed], except_=session.id),
        }
        if document is not None:
            ack["document"] = document
        session.send_message(ack)

    async def _notification_write(self, session: Session, message: dict[str, Any]) -> None:
        """A write to the own per-user room changes the read, seen and archived times only."""
        op = message["op"]
        data = op["document"]["data"] if op["op"] == "upsert" else None
        if not isinstance(data, dict) or data.get("type") != protocol.NOTIFICATION_TYPE:
            self._reject(session, message, 422, "A per-user room takes only notification upserts.")
            return
        # A time goes from None to a value only once. So a queued write with old values does not
        # undo a newer change (for example, a mark read with `archivedAt: null` after an archive).
        user_id = _user_id(session.user)
        stored = await self._call(self.notifications.get, user_id, data["id"])
        if stored is None:
            self._reject(session, message, 404, "Not found")
            return
        attributes = data.get("attributes") or {}
        changes = {
            key: value
            for key, value in attributes.items()
            if key in ("readAt", "seenAt", "archivedAt")
            and isinstance(value, str)
            and stored["attributes"].get(key) is None
        }
        changed = await self._call(self.notifications.update, user_id, data["id"], changes)
        if changed is None:
            self._reject(session, message, 404, "Not found")
            return
        document = {"data": changed}
        cursor = await self._feed(
            message["room"], [{"op": "upsert", "document": document}], except_=session.id
        )
        session.send_message({"type": "ack", "ref": message["id"], "cursor": cursor, "document": document})

    def _reject(self, session: Session, message: Mapping[str, Any], status: int, title: str) -> None:
        session.send_message(
            {
                "type": "reject",
                "ref": message["id"],
                "status": status,
                "errors": [{"status": str(status), "title": title}],
            }
        )

    async def _store_update(self, session: Session, room: str, doc: str, update: str) -> None:
        await self._writable(session, room)
        validate = self._validate_update
        if validate is not None and not await self._valid_update(validate, session, room, doc, update):
            raise Refusal("invalid-message", "The update is not valid.")
        try:
            await self._call(self._docs.append, room, doc, update)
        except TooLarge as error:
            raise Refusal("too-large", str(error)) from error
        relay = {"type": "doc-update", "room": room, "doc": doc, "update": update, "origin": session.id}
        await self._call(self._fanout.deliver, room, relay, except_=session.id)

    async def _valid_update(
        self, validate: Callable[..., Any], session: Session, room: str, doc: str, update: str
    ) -> bool:
        context = {"user": session.user, "session": session.id, "room": room, "doc": doc}
        try:
            return (await self._call(validate, base64.b64decode(update), context)) is True
        except Exception as error:
            await self._report(error)
            return False

    async def _sync(self, session: Session, room: str, doc: str) -> None:
        updates = list(await self._call(self._docs.load, room, doc))
        if not updates:
            updates = [""]
        elif len(updates) > 1 and self._merge_updates is not None:
            try:
                merged = await self._call(self._merge_updates, [base64.b64decode(u) for u in updates])
                updates = [base64.b64encode(merged).decode("ascii")]
            except Exception as error:
                # One bad stored update must not make the doc unloadable: send them one by one.
                await self._report(error)
        for update in updates:
            session.send_message({"type": "doc-sync", "room": room, "doc": doc, "step": 2, "update": update})

    async def _checked_awareness(self, session: Session, room: str, state: dict[str, Any]) -> dict[str, Any]:
        """The state to relay: the one of `authorize_awareness`, or the state with the user id."""
        if self._authorize_awareness is not None:
            checked = await self._call(self._authorize_awareness, session.user, room, state)
            if not isinstance(checked, dict):
                raise Refusal("forbidden", "You cannot send this awareness state.")
            return checked
        if session.user is None or not isinstance(state.get("user"), dict):
            return state
        # The name and the other fields are client data. Only the id comes from the server.
        return {**state, "user": {**state["user"], "id": _user_id(session.user)}}

    async def _awareness_state(self, session: Session, room: str, state: dict[str, Any] | None) -> None:
        if state is None:
            await self._clear_awareness(session.id, room)
            return
        self._awareness.setdefault(room, {})[session.id] = (state, self._clock())
        relay = {"type": "awareness", "room": room, "clientId": session.id, "state": state}
        await self._call(self._fanout.deliver, room, relay, except_=session.id)

    async def _clear_awareness(self, session_id: str, room: str) -> None:
        states = self._awareness.get(room)
        if states is None or session_id not in states:
            return
        del states[session_id]
        if not states:
            del self._awareness[room]
        relay = {"type": "awareness", "room": room, "clientId": session_id, "state": None}
        await self._call(self._fanout.deliver, room, relay, except_=session_id)


# The notification endpoints (ADR 0012), as the Node server and the gem have them.

NOTIFICATION_FILTERS = ("unread", "all", "archived")
_JSON_API = b"application/vnd.api+json"


def _api_error(status: int, title: str) -> tuple[int, dict[str, Any]]:
    return status, {"errors": [{"status": str(status), "title": title}]}


async def handle_notifications(
    server: Server,
    method: str,
    path: str,
    query: Mapping[str, str],
    authorization: str | None,
) -> tuple[int, dict[str, Any]]:
    """Serves one request to the notification endpoints, with no web framework.

    - `GET /?filter=unread|all|archived&before=<next>&limit=<n>`: a page of notifications, the
      newest first, as a JSON:API document with `meta.next` and `meta.unread`.
    - `POST /read-all`: marks each unread notification as read.

    `path` is the path under the mount point. The user comes from the
    `Authorization: Bearer <token>` header and the `authenticate` hook. Gives the status and
    the JSON:API body.
    """
    header = authorization or ""
    user = await server.authenticate(header[len("Bearer ") :] if header.startswith("Bearer ") else None)
    if user is None or user is False:
        return _api_error(401, "Unauthorized")
    user_id = _user_id(user)
    route = path[:-1] if path.endswith("/") else path
    if method == "GET" and route == "":
        return await _list_notifications(server, user_id, query)
    if method == "POST" and route == "/read-all":
        return 200, {"meta": {"updated": await server.mark_all_read(user_id)}}
    return _api_error(404, "Not found")


async def _list_notifications(
    server: Server, user_id: str, query: Mapping[str, str]
) -> tuple[int, dict[str, Any]]:
    filter = query.get("filter", "all")
    if filter not in NOTIFICATION_FILTERS:
        return _api_error(400, "Unknown filter")
    try:
        limit = int(query.get("limit", 20))
    except ValueError:
        limit = 20
    page = await server._call(
        server.notifications.list, user_id, filter=filter, before=query.get("before"), limit=limit
    )
    unread = await server._call(server.notifications.unread_count, user_id)
    return 200, {"data": page["data"], "meta": {"next": page["next"], "unread": unread}}


class NotificationsApp:
    """The notification endpoints as a small ASGI app around `handle_notifications`.

    `server` is a Server, or a function that gives it, so an app can mount the endpoints
    before the server starts. The content type of each answer is `application/vnd.api+json`.
    """

    def __init__(self, server: Server | Callable[[], Server]) -> None:
        self._server = server

    async def __call__(
        self,
        scope: Mapping[str, Any],
        receive: Callable[[], Awaitable[Mapping[str, Any]]],
        send: Callable[[Mapping[str, Any]], Awaitable[None]],
    ) -> None:
        if scope["type"] == "lifespan":
            await _lifespan(receive, send)
            return
        if scope["type"] != "http":
            raise ValueError("dovetail: NotificationsApp serves only HTTP")
        while True:
            # Read the body (the endpoints do not use it) until its end.
            event = await receive()
            if event["type"] == "http.disconnect":
                return
            if not event.get("more_body"):
                break
        server = self._server() if callable(self._server) else self._server
        path: str = scope.get("path", "")
        root: str = scope.get("root_path", "")
        if root and path.startswith(root):
            path = path[len(root) :]
        query = dict(parse_qsl(scope.get("query_string", b"").decode("latin-1"), keep_blank_values=True))
        authorization = next(
            (
                value.decode("latin-1")
                for key, value in scope.get("headers", [])
                if key.lower() == b"authorization"
            ),
            None,
        )
        status, body = await handle_notifications(server, scope["method"], path, query, authorization)
        data = protocol.encode(body).encode("utf-8")
        headers = [(b"content-type", _JSON_API), (b"content-length", str(len(data)).encode("ascii"))]
        await send({"type": "http.response.start", "status": status, "headers": headers})
        await send({"type": "http.response.body", "body": data})


async def _lifespan(
    receive: Callable[[], Awaitable[Mapping[str, Any]]],
    send: Callable[[Mapping[str, Any]], Awaitable[None]],
) -> None:
    while True:
        event = await receive()
        if event["type"] == "lifespan.startup":
            await send({"type": "lifespan.startup.complete"})
        elif event["type"] == "lifespan.shutdown":
            await send({"type": "lifespan.shutdown.complete"})
            return
