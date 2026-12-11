"""The HTTP side of the server as one ASGI app, with the routes of the Node server (ADR 0032).

- ``GET /ws``: the WebSocket endpoint.
- ``GET /sse`` and ``POST /sse``: the SSE endpoint. Each POST names its stream in the
  ``Dovetail-Connection`` header, and has the ``Authorization`` header of the stream.
- ``/socket.io``: the Socket.IO endpoint, with the ``socketio`` extra (python-socketio).
- ``GET /notifications`` and ``POST /notifications/read-all``: the notification endpoints.
- ``POST /locks``: the record locks, when the app has a keeper.
- ``POST /comments``: the comments, when the app has a board.
- ``POST /support``: the support chat, when the app has a desk.
- ``POST /ai``: the cancel of a streamed AI response, when the app has the responses.
- ``POST /webhooks/<source>`` and ``POST /webhooks``: the webhook inbox and the retry of a
  delivery, when the app has the webhooks.

The app runs under each ASGI server (Uvicorn, Daphne, Hypercorn) and in each ASGI framework
(Django, Starlette, FastAPI).
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import uuid
from collections.abc import Awaitable, Callable
from typing import Any, Protocol
from urllib.parse import parse_qsl

from .server import Server, Session, user_id_of

Scope = dict[str, Any]
Receive = Callable[[], Awaitable[dict[str, Any]]]
Send = Callable[[dict[str, Any]], Awaitable[None]]
ASGIApp = Callable[[Scope, Receive, Send], Awaitable[None]]

#: The limits of the endpoints, next to the limits of the server.
DEFAULT_LIMITS: dict[str, int] = {
    "max_connections": 10_000,
    "max_buffered_bytes": 4 * 1024 * 1024,
    "ping_ms": 30_000,
    "hello_timeout_ms": 10_000,
}
#: The seconds between two comment lines of an event stream.
HEARTBEAT = 15.0
#: The seconds between two sweeps of the old awareness states.
SWEEP_EVERY = 5.0
JSON_API = (b"content-type", b"application/vnd.api+json")
FILTERS = ("unread", "all", "archived")


class Bus(Protocol):
    """Carries the frames of ``POST /sse`` between the processes of an app.

    A POST can arrive in a process that does not have the stream. With a bus, each POST goes on
    the bus, and the process of the stream takes it.
    """

    async def publish(self, message: dict[str, str]) -> None: ...

    async def subscribe(self, listener: Callable[[dict[str, str]], None]) -> Callable[[], None]: ...


class Connection:
    """The sink of one session: the frames that wait for the wire, and the close.

    ``send_text`` and ``close`` do not block. One task of the connection writes the queue to the
    wire, so a slow client does not stop a broadcast to the other members.
    """

    def __init__(self, max_buffered_bytes: int) -> None:
        self.queue: asyncio.Queue[tuple[str, Any, Any]] = asyncio.Queue()
        self.session: Session | None = None
        self._max = max_buffered_bytes
        self._buffered = 0
        self._closing = False

    @property
    def closing(self) -> bool:
        return self._closing

    def send_text(self, text: str) -> None:
        if self._closing:
            return
        self._buffered += len(text)
        # A client that does not read must not fill the memory of the server.
        if self._buffered > self._max:
            return self.close(1013, "too slow")
        self.queue.put_nowait(("text", text, None))

    def close(self, code: int, reason: str) -> None:
        if self._closing:
            return
        self._closing = True
        self.queue.put_nowait(("close", code, reason))

    def sent(self, text: str) -> None:
        """Tells the connection that the wire took a frame."""
        self._buffered -= len(text)


class Hub:
    """The connections of this process, for each endpoint."""

    def __init__(self, server: Server, limits: dict[str, int] | None = None, bus: Bus | None = None) -> None:
        self.server = server
        self.limits = {**DEFAULT_LIMITS, **server.limits, **(limits or {})}
        self.bus = bus
        self.size = 0
        #: The event loop of the connections. None before the first connection.
        self.loop: asyncio.AbstractEventLoop | None = None
        #: The open event streams: the connection, the digest of the ``Authorization`` header, the frames.
        self.streams: dict[str, tuple[Connection, str, asyncio.Queue[str | None]]] = {}
        self._sweeper: asyncio.Task[None] | None = None
        self._unsubscribe: Callable[[], None] | None = None
        self._subscribed = False
        self._timers: set[asyncio.TimerHandle] = set()
        self._tasks: set[asyncio.Task[Any]] = set()

    @property
    def full(self) -> bool:
        return self.size >= self.limits["max_connections"]

    def open(self) -> Connection:
        """A new connection with its session. A session with no ``hello`` in time closes with 1008."""
        connection = Connection(self.limits["max_buffered_bytes"])
        session = self.server.connect(connection)
        connection.session = session
        self.size += 1
        self._sweep()
        loop = self.loop = asyncio.get_running_loop()
        timer: asyncio.TimerHandle | None = None

        def expire() -> None:
            if timer:
                self._timers.discard(timer)
            self.spawn(session.close_without_hello())

        timer = loop.call_later(self.limits["hello_timeout_ms"] / 1000, expire)
        self._timers.add(timer)
        return connection

    async def close(self, connection: Connection) -> None:
        """Ends the session of a connection that closed."""
        self.size -= 1
        if connection.session:
            await connection.session.closed()

    def spawn(self, work: Awaitable[Any]) -> asyncio.Task[Any]:
        """Runs work in a task, and keeps the task until it ends."""
        task = asyncio.ensure_future(work)
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return task

    async def add_stream(self, id: str, connection: Connection, auth: str) -> asyncio.Queue[str | None]:
        frames: asyncio.Queue[str | None] = asyncio.Queue()
        self.streams[id] = (connection, auth, frames)
        # With a bus, the hub listens to it while it has a stream.
        if self.bus and not self._subscribed:
            self._subscribed = True
            self._unsubscribe = await self.bus.subscribe(self._from_bus)
            # Each stream ended while the bus confirmed the subscription.
            if not self.streams:
                self._stop_listening()
        return frames

    def remove_stream(self, id: str) -> None:
        self.streams.pop(id, None)
        if not self.streams:
            self._stop_listening()

    def _stop_listening(self) -> None:
        if self._unsubscribe:
            self._unsubscribe()
            self._unsubscribe = None
            self._subscribed = False

    async def post(self, id: str, auth: str, text: str) -> int:
        """Gives the frame of a ``POST /sse`` to its stream. Answers the HTTP status."""
        if self.bus:
            # Each frame goes on the bus, also for a stream of this process. Thus a frame does not
            # go before a frame that the client sent earlier to another process.
            await self.bus.publish({"connection": id, "auth": auth, "text": text})
            return 202
        stream = self.streams.get(id)
        if not stream:
            return 404
        if stream[1] != auth:
            return 403
        stream[2].put_nowait(text)
        return 202

    def stop(self) -> None:
        """Stops the timers and the tasks of the hub. For tests and for the end of the process."""
        for timer in self._timers:
            timer.cancel()
        self._timers.clear()
        if self._sweeper:
            self._sweeper.cancel()
            self._sweeper = None

    def _from_bus(self, message: dict[str, str]) -> None:
        stream = self.streams.get(message.get("connection", ""))
        if not stream:
            return
        connection, auth, frames = stream
        # This process cannot answer 403 to the POST of another process, so it ends the stream.
        # The client then connects again, as after a POST that fails.
        if message.get("auth") != auth:
            return connection.close(1008, "forbidden")
        frames.put_nowait(message.get("text", ""))

    def _sweep(self) -> None:
        if self._sweeper and not self._sweeper.done():
            return

        async def sweep() -> None:
            while True:
                await asyncio.sleep(SWEEP_EVERY)
                await self.server.sweep_awareness()

        self._sweeper = asyncio.ensure_future(sweep())


class DovetailASGI:
    """The routes of a Dovetail server as an ASGI app.

    ::

        app = DovetailASGI(server, path="/dovetail")
        # uvicorn module:app

    ``path`` is the path of the routes. ``fallback`` is the ASGI app for each other path, as the
    ASGI app of Django. ``locks`` is the keeper of the record locks (``dovetail_sync.locks.Keeper``),
    or a function that gives it: the app then serves ``POST /locks``. ``comments`` is the board of
    the comments (``dovetail_sync.comments.Board``), or a function that gives it: the app then
    serves ``POST /comments``. ``ai`` is the streamed AI responses (``dovetail_sync.ai.Responses``),
    or a function that gives them: the app then serves ``POST /ai``. ``webhooks`` is the webhook
    inbox and outbox (``dovetail_sync.webhooks.Webhooks``), or a function that gives it: the app
    then serves ``POST /webhooks/<source>`` and ``POST /webhooks``. ``support`` is the desk of the
    support chat (``dovetail_sync.support.Desk``), or a function that gives it: the app then
    serves ``POST /support``.
    ``socketio`` takes ``False`` (no Socket.IO endpoint), or options of
    ``socketio.AsyncServer``, as ``{"cors_allowed_origins": [...]}``.
    """

    def __init__(
        self,
        server: Server,
        *,
        path: str = "",
        fallback: ASGIApp | None = None,
        limits: dict[str, int] | None = None,
        bus: Bus | None = None,
        socketio: bool | dict[str, Any] = True,
        locks: Any = None,
        comments: Any = None,
        ai: Any = None,
        webhooks: Any = None,
        support: Any = None,
    ) -> None:
        self.server = server
        self.path = path.rstrip("/")
        self.fallback = fallback
        self.locks = locks
        self.comments = comments
        self.ai = ai
        self.webhooks = webhooks
        self.support = support
        self.hub = Hub(server, limits, bus)
        self._socketio: ASGIApp | None = None
        if socketio is not False:
            from .socketio import socketio_app

            self._socketio = socketio_app(
                self.hub, f"{self.path}/socket.io", {} if socketio is True else socketio
            )

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "lifespan":
            return await self._lifespan(scope, receive, send)
        full = scope.get("path", "")
        inside = full == self.path or full.startswith(f"{self.path}/")
        route = full[len(self.path) :].rstrip("/") if inside else None
        if route is not None and scope["type"] == "websocket" and route == "/ws":
            return await self._websocket(receive, send)
        if (
            route is not None
            and (route == "/socket.io" or route.startswith("/socket.io/"))
            and self._socketio
        ):
            return await self._socketio(scope, receive, send)
        if route is not None and scope["type"] == "http":
            method = scope["method"]
            if (method, route) == ("GET", "/sse"):
                return await self._stream(scope, receive, send)
            if (method, route) == ("POST", "/sse"):
                return await self._post(scope, receive, send)
            if (method, route) == ("GET", "/notifications"):
                return await self._notifications(scope, send)
            if (method, route) == ("POST", "/notifications/read-all"):
                return await self._read_all(scope, send)
            if route == "/locks" and self.locks is not None:
                return await self._locks(scope, receive, send)
            if route == "/comments" and self.comments is not None:
                return await self._comments(scope, receive, send)
            if route == "/support" and self.support is not None:
                return await self._support(scope, receive, send)
            if route == "/ai" and self.ai is not None:
                return await self._ai(scope, receive, send)
            if self.webhooks is not None and (route == "/webhooks" or route.startswith("/webhooks/")):
                return await self._webhooks(route[10:], scope, receive, send)
            if route in ("/ws", "/sse", "/notifications", "/notifications/read-all") or not self.fallback:
                return await _error(
                    send,
                    404 if route != "/ws" else 426,
                    "Not found" if route != "/ws" else "Upgrade Required",
                )
        if self.fallback:
            return await self.fallback(scope, receive, send)
        if scope["type"] == "websocket":
            await receive()
            return await send({"type": "websocket.close", "code": 1008})
        await _error(send, 404, "Not found")

    async def _lifespan(self, scope: Scope, receive: Receive, send: Send) -> None:
        if self.fallback:
            return await self.fallback(scope, receive, send)
        while True:
            event = await receive()
            if event["type"] == "lifespan.startup":
                await send({"type": "lifespan.startup.complete"})
            elif event["type"] == "lifespan.shutdown":
                self.hub.stop()
                await send({"type": "lifespan.shutdown.complete"})
                return

    async def _websocket(self, receive: Receive, send: Send) -> None:
        if (await receive())["type"] != "websocket.connect":
            return
        await send({"type": "websocket.accept"})
        if self.hub.full:
            # A WebSocket over the limit closes with 1013, as on the Node server.
            return await send({"type": "websocket.close", "code": 1013, "reason": "too many connections"})
        connection = self.hub.open()
        session = connection.session
        assert session is not None
        maximum = self.hub.limits["max_message_bytes"]

        async def write() -> None:
            while True:
                kind, first, second = await connection.queue.get()
                if kind == "close":
                    return await send({"type": "websocket.close", "code": first, "reason": second})
                await send({"type": "websocket.send", "text": first})
                connection.sent(first)

        writer = self.hub.spawn(write())
        try:
            while True:
                event = await receive()
                if event["type"] != "websocket.receive":
                    break
                # A binary frame is not JSON text, so it gets an ``invalid-message`` error.
                text = event.get("text")
                if text is None:
                    text = ""
                if len(text) > maximum or len(text.encode("utf-8", "surrogatepass")) > maximum:
                    connection.close(1009, "too large")
                    continue
                await session.receive(text)
        finally:
            await self.hub.close(connection)
            # The frames that wait go out first, as the close frame of the server.
            connection.close(1000, "")
            with contextlib.suppress(Exception):
                await asyncio.wait_for(writer, 1)
            writer.cancel()

    async def _stream(self, scope: Scope, receive: Receive, send: Send) -> None:
        if self.hub.full:
            return await _error(send, 503, "Too many connections")
        id = str(uuid.uuid4())
        connection = self.hub.open()
        session = connection.session
        assert session is not None
        # Before the ``open`` event, so the first POST finds the stream (also on the bus).
        frames = await self.hub.add_stream(id, connection, _digest(scope))
        await send(
            {
                "type": "http.response.start",
                "status": 200,
                "headers": [
                    (b"content-type", b"text/event-stream"),
                    (b"cache-control", b"no-cache"),
                    (b"x-accel-buffering", b"no"),
                ],
            }
        )

        async def body(text: str) -> None:
            await send({"type": "http.response.body", "body": text.encode("utf-8"), "more_body": True})

        async def watch() -> None:
            # A client sends nothing on the stream: the next event is the disconnect.
            while (await receive())["type"] != "http.disconnect":
                pass
            connection.close(1001, "the stream closed")

        async def work() -> None:
            # The frames of the POSTs run one at a time, in order.
            while (text := await frames.get()) is not None:
                await session.receive(text)

        tasks = [self.hub.spawn(watch()), self.hub.spawn(work())]
        try:
            await body(f"event: open\ndata: {json.dumps({'connection': id})}\n\n")
            while True:
                try:
                    kind, first, _ = await asyncio.wait_for(connection.queue.get(), HEARTBEAT)
                except TimeoutError:
                    # A comment line keeps an idle stream open through proxies.
                    await body(": ping\n\n")
                    continue
                if kind == "close":
                    break
                # A frame is one line of JSON, so it is one ``data`` line.
                await body(f"data: {first}\n\n")
                connection.sent(first)
        finally:
            self.hub.remove_stream(id)
            for task in tasks:
                task.cancel()
            await self.hub.close(connection)
            with contextlib.suppress(Exception):
                await send({"type": "http.response.body", "body": b"", "more_body": False})

    async def _post(self, scope: Scope, receive: Receive, send: Send) -> None:
        maximum = self.hub.limits["max_message_bytes"]
        chunks: list[bytes] = []
        size = 0
        while True:
            event = await receive()
            if event["type"] != "http.request":
                return
            chunk = event.get("body", b"")
            size += len(chunk)
            if size > maximum:
                return await _error(send, 413, "Payload Too Large")
            chunks.append(chunk)
            if not event.get("more_body"):
                break
        try:
            text = b"".join(chunks).decode("utf-8")
        except UnicodeDecodeError:
            # The session answers a frame that is not valid with an ``invalid-message`` error.
            text = ""
        status = await self.hub.post(_header(scope, b"dovetail-connection"), _digest(scope), text)
        if status == 202:
            await send({"type": "http.response.start", "status": 202, "headers": []})
            return await send({"type": "http.response.body", "body": b""})
        await _error(send, status, "Not found" if status == 404 else "Forbidden")

    async def _locks(self, scope: Scope, receive: Receive, send: Send) -> None:
        from .locks import MAX_BODY

        await self._module(self.locks, MAX_BODY, scope, receive, send)

    async def _comments(self, scope: Scope, receive: Receive, send: Send) -> None:
        from .comments import MAX_REQUEST

        await self._module(self.comments, MAX_REQUEST, scope, receive, send)

    async def _support(self, scope: Scope, receive: Receive, send: Send) -> None:
        from .support import MAX_REQUEST

        await self._module(self.support, MAX_REQUEST, scope, receive, send)

    async def _ai(self, scope: Scope, receive: Receive, send: Send) -> None:
        from .ai import MAX_BODY

        await self._module(self.ai, MAX_BODY, scope, receive, send)

    async def _webhooks(self, name: str, scope: Scope, receive: Receive, send: Send) -> None:
        from .webhooks import MAX_REQUEST

        if not name:
            return await self._module(self.webhooks, MAX_REQUEST, scope, receive, send)
        if "/" in name:
            return await _error(send, 404, "Not found")
        if scope["method"] != "POST":
            return await _error(send, 405, "Method not allowed")
        hooks = self.webhooks() if callable(self.webhooks) else self.webhooks
        body = await _body(receive, hooks.max_body)
        if body is None:
            return
        headers = {
            key.decode("latin-1").lower(): value.decode("latin-1") for key, value in scope.get("headers", [])
        }
        status, answer = await hooks.receive(name, headers, body)
        await _json(send, status, answer)

    async def _module(self, module: Any, most: int, scope: Scope, receive: Receive, send: Send) -> None:
        """The HTTP endpoint of a module: it reads the body, and the module gives the answer."""
        module = module() if callable(module) else module
        body = await _body(receive, most)
        if body is None:
            return
        status, answer = await module.handle(scope["method"], _header(scope, b"authorization"), body)
        await _json(send, status, answer)

    async def _user(self, scope: Scope) -> Any:
        header = _header(scope, b"authorization")
        return await self.server.authenticate(header[7:] if header.startswith("Bearer ") else None)

    async def _notifications(self, scope: Scope, send: Send) -> None:
        user = await self._user(scope)
        if user is None:
            return await _error(send, 401, "Unauthorized")
        query = dict(parse_qsl(scope.get("query_string", b"").decode("latin-1")))
        chosen = query.get("filter", "all")
        if chosen not in FILTERS:
            return await _error(send, 400, "Unknown filter")
        try:
            limit = int(query.get("limit", 20))
        except ValueError:
            limit = 20
        from .server import call

        store = self.server.notifications
        user_id = user_id_of(user)
        page = await call(store.list, user_id, filter=chosen, before=query.get("before"), limit=limit)
        unread = await call(store.unread_count, user_id)
        await _json(send, 200, {"data": page["data"], "meta": {"next": page["next"], "unread": unread}})

    async def _read_all(self, scope: Scope, send: Send) -> None:
        user = await self._user(scope)
        if user is None:
            return await _error(send, 401, "Unauthorized")
        updated = await self.server.mark_all_read(user_id_of(user))
        await _json(send, 200, {"meta": {"updated": updated}})


async def _body(receive: Receive, most: int) -> bytes | None:
    """The body of a request, until one byte more than ``most``. None when the client went away."""
    body = b""
    while len(body) <= most:
        event = await receive()
        if event["type"] != "http.request":
            return None
        body += event.get("body", b"")
        if not event.get("more_body"):
            break
    return body


def _header(scope: Scope, name: bytes) -> str:
    for key, value in scope.get("headers", []):
        if key.lower() == name:
            return value.decode("latin-1")
    return ""


def _digest(scope: Scope) -> str:
    """The streams and the bus keep only the SHA-256 of an ``Authorization`` header."""
    return hashlib.sha256(_header(scope, b"authorization").encode("latin-1")).hexdigest()


async def _json(send: Send, status: int, body: dict[str, Any]) -> None:
    await send({"type": "http.response.start", "status": status, "headers": [JSON_API]})
    await send({"type": "http.response.body", "body": json.dumps(body).encode("utf-8")})


async def _error(send: Send, status: int, title: str) -> None:
    await _json(send, status, {"errors": [{"status": str(status), "title": title}]})
