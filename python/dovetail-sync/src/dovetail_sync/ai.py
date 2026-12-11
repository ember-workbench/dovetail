"""Streamed AI responses: a server sends the text of a model to the members of a room.

A response is an ``ai-response`` resource in the store feed, so it needs no new message and
works on each transport. The module does not call a model: your code reads the stream of your
provider, and gives each piece of text to the response.

::

    responses = Responses(server)
    app = DovetailASGI(server, ai=responses)

    async with responses.stream(rooms=f"chat:{chat_id}", model=model, requester=user) as response:
        async with client.messages.stream(model=model, max_tokens=1024, messages=messages) as stream:
            async for text in stream.text_stream:
                await response.append(text)
"""

from __future__ import annotations

import asyncio
import contextlib
import copy
import datetime
import json
import time
import uuid
from collections.abc import AsyncIterable, AsyncIterator, Callable
from typing import Any

from .server import call, user_id_of

TYPE = "ai-response"
STATES = ("streaming", "done", "failed", "cancelled")
ACTIONS = ("cancel",)
MAX_BODY = 4096

Resource = dict[str, Any]

_TITLES = {400: "Bad request", 401: "Unauthorized", 403: "Forbidden", 404: "Not found"}
_TITLES.update({405: "Method not allowed", 413: "Content too large"})


class Cancelled(Exception):
    """The response is cancelled, or too long: stop to read the model.

    ``Responses.stream`` takes this error, so the block only has to let it go.
    """

    def __init__(self, message: str = "The response is cancelled") -> None:
        super().__init__(message)


def room(id: Any) -> str:
    """The default room of a response: only this response goes there."""
    if not str(id or ""):
        raise ValueError("dovetail: ai.room needs a response id")
    return f"ai:{id}"


class MemoryAiStore:
    """The responses in the memory of one process. For one process, and for tests.

    A store has ``save(response, rooms, expires_at)``, ``load(id)`` (gives ``(response, rooms)``
    or None), ``list(room, now)`` (the responses of a room that are not expired, the oldest
    first), ``cancel(id)`` (keeps a cancel request) and ``cancelled(id)``. The methods can be
    coroutine functions. The times are seconds, as ``time.time()`` gives them.
    """

    def __init__(self) -> None:
        self._responses: dict[str, tuple[Resource, list[str], float | None]] = {}
        self._cancelled: set[str] = set()

    def save(self, response: Resource, rooms: list[str], expires_at: float | None) -> None:
        self._responses[response["id"]] = (copy.deepcopy(response), list(rooms), expires_at)

    def load(self, id: str) -> tuple[Resource, list[str]] | None:
        entry = self._responses.get(id)
        return (copy.deepcopy(entry[0]), list(entry[1])) if entry else None

    def list(self, room: str, now: float) -> list[Resource]:
        old = [id for id, entry in self._responses.items() if entry[2] is not None and entry[2] <= now]
        for id in old:
            del self._responses[id]
            self._cancelled.discard(id)
        return [copy.deepcopy(found) for found, rooms, _ in self._responses.values() if room in rooms]

    def cancel(self, id: str) -> None:
        self._cancelled.add(id)

    def cancelled(self, id: str) -> bool:
        return id in self._cancelled


class Response:
    """One response. ``append`` adds text, and ``finish``, ``fail`` or ``cancel`` ends it."""

    def __init__(self, owner: Responses, resource: Resource, rooms: list[str]) -> None:
        self._owner = owner
        self._rooms = rooms
        self._waiting = ""
        self._sent_at: float | None = None
        self._lock = asyncio.Lock()
        #: The response as it is now, with its whole text.
        self.resource = resource
        self.id: str = resource["id"]

    @property
    def cancelled(self) -> bool:
        return self._attributes["state"] == "cancelled"

    @property
    def finished(self) -> bool:
        return self._attributes["state"] != "streaming"

    async def append(self, text: str) -> None:
        """Adds text to the response.

        Raises ``Cancelled`` when the response is cancelled or too long, so the code that reads
        the model stops.
        """
        text = str(text)
        async with self._lock:
            if self.cancelled:
                raise Cancelled
            if self.finished or not text:
                return
            attributes = self._attributes
            taken = text[: max(self._owner.max_length - len(attributes["text"]), 0)]
            attributes["text"] += taken
            self._waiting += taken
            if len(taken) < len(text):
                attributes["stopReason"] = "max_length"
                await self._close("done")
                raise Cancelled("The response is too long")
            now = self._owner.time()
            # A clock in seconds has a small error at this size: a microsecond is the tolerance.
            if self._sent_at is not None and now - self._sent_at < self._owner.throttle - 1e-6:
                return
            # Sends the text that waits. Another process can ask to cancel: this process sees
            # it here.
            self._sent_at = now
            attributes["seq"] += 1
            delta, self._waiting = self._waiting, ""
            await self._owner.publish(self.resource, self._rooms, delta)
            if await self._owner.cancel_asked(self.id):
                await self._close("cancelled")
                raise Cancelled

    async def finish(self, *, stop_reason: str | None = None, usage: dict[str, Any] | None = None) -> None:
        """The model is done. ``usage`` has ``input_tokens`` and ``output_tokens``."""
        async with self._lock:
            if self.finished:
                return
            if stop_reason:
                self._attributes["stopReason"] = str(stop_reason)
            if usage:
                self._attributes["usage"] = {
                    "inputTokens": usage.get("input_tokens", usage.get("inputTokens")),
                    "outputTokens": usage.get("output_tokens", usage.get("outputTokens")),
                }
            await self._close("done")

    async def fail(self, error: Any) -> None:
        async with self._lock:
            if self.finished:
                return
            # The message only: a traceback can show paths and data of the server.
            self._attributes["error"] = str(error)
            await self._close("failed")

    async def cancel(self) -> None:
        async with self._lock:
            if not self.finished:
                await self._close("cancelled")

    @property
    def _attributes(self) -> dict[str, Any]:
        return self.resource["attributes"]

    async def _close(self, state: str) -> None:
        attributes = self._attributes
        attributes.update(state=state, finishedAt=self._owner.timestamp(), seq=attributes["seq"] + 1)
        self._waiting = ""
        self._owner.closed(self.id)
        await self._owner.publish(self.resource, self._rooms, None)


class Responses:
    """Streamed AI responses on a Dovetail server.

    ``throttle``: the shortest time in seconds between two messages with new text of one
    response. ``keep``: the seconds that a finished response stays for a member that joins
    later. ``max_length``: the most characters of a response. ``store``: with more than one
    process, a store that the processes share. ``can_cancel``: a function that gets
    ``(user, response)`` and says if the user can stop a response that another user asked for
    (default: no other user can). ``provider``: the provider of the model, for the span.
    ``otel``: the OpenTelemetry API, an object with ``trace`` and ``propagate`` (default: the
    ``opentelemetry`` package, when the app has it; None for no traces).
    """

    def __init__(
        self,
        server: Any,
        *,
        throttle: float = 0.05,
        keep: float = 300,
        max_length: int = 1_000_000,
        store: Any = None,
        clock: Callable[[], float] = time.time,
        id: Callable[[], str] | None = None,
        can_cancel: Callable[[Any, Resource], Any] | None = None,
        provider: str | None = None,
        otel: Any = "default",
    ) -> None:
        self.server = server
        self.throttle = throttle
        self.max_length = max_length
        self.time = clock
        self._keep = keep
        self._store = store or MemoryAiStore()
        self._make_id = id or (lambda: str(uuid.uuid4()))
        self._can_cancel = can_cancel
        self._provider = provider
        self._otel = _opentelemetry() if otel == "default" else otel
        self._open: dict[str, Response] = {}
        self._stop = server.snapshot(self._snapshot)

    async def start(
        self,
        *,
        id: Any = None,
        rooms: Any = None,
        model: str | None = None,
        requester: Any = None,
        metadata: dict[str, Any] | None = None,
        traceparent: str | None = None,
    ) -> Response:
        """Starts a response and publishes it.

        ``rooms``: the rooms that get the response (default: the room of the response,
        ``ai:<id>``). ``requester``: the user that asked; that user can stop the response.
        ``metadata``: data of your app, which each member of the room reads.
        """
        id = str(id or self.new_id())
        names = (
            [room(id)] if rooms is None else [rooms] if isinstance(rooms, str) else [str(r) for r in rooms]
        )
        asked = None if requester is None else {"type": "user", "id": user_id_of(requester)}
        resource: Resource = {
            "type": TYPE,
            "id": id,
            "attributes": {
                "state": "streaming",
                "seq": 0,
                "text": "",
                "delta": None,
                "model": None if model is None else str(model),
                "startedAt": self.timestamp(),
                "finishedAt": None,
                "error": None,
                "stopReason": None,
                "usage": None,
                "metadata": json.loads(json.dumps(metadata or {})),
                "traceparent": traceparent or self._active_trace(),
            },
            "relationships": {"requester": {"data": asked}},
        }
        response = Response(self, resource, names)
        self._open[id] = response
        await self.publish(resource, names, None)
        return response

    @contextlib.asynccontextmanager
    async def stream(self, **init: Any) -> AsyncIterator[Response]:
        """Starts a response for the block, and finishes it at the end of the block.

        The block adds the text (``await response.append(text)``). It can call
        ``response.finish(stop_reason=..., usage=...)`` itself. The response fails when the
        block raises, and the error goes on. A cancel ends the block with no error.
        """
        id = str(init.pop("id", None) or self.new_id())
        with self.span(id, init) as describe:
            response = await self.start(id=id, **init)
            try:
                yield response
                await response.finish()
            except Cancelled:
                pass
            except BaseException as error:
                await response.fail(error)
                raise
            finally:
                describe(response.resource["attributes"])

    async def pipe(self, source: AsyncIterable[str], **init: Any) -> Resource:
        """Reads the text of an async iterable into a new response. Gives the response."""
        async with self.stream(**init) as response:
            async for text in source:
                await response.append(text)
        return response.resource

    async def cancel(self, id: Any) -> bool:
        """Stops a response.

        In the process that writes it, it stops at once. From another process, it stops at the
        next message of the response. False when there is no such response in work.
        """
        local = self._open.get(str(id))
        if local:
            await local.cancel()
            return True
        found = await call(self._store.load, str(id))
        if not found or found[0]["attributes"]["state"] != "streaming":
            return False
        await call(self._store.cancel, str(id))
        return True

    async def get(self, id: Any) -> Resource | None:
        """A response, with its whole text until now."""
        local = self._open.get(str(id))
        if local:
            return local.resource
        found = await call(self._store.load, str(id))
        return found[0] if found else None

    async def can_cancel(self, user: Any, response: Resource) -> bool:
        """True when ``user`` can stop the response: the user that asked, or a user of the rule."""
        asked = response["relationships"]["requester"]["data"]
        if asked and asked["id"] == user_id_of(user):
            return True
        return self._can_cancel is not None and (await call(self._can_cancel, user, response)) is True

    async def handle(self, method: str, authorization: str, body: bytes) -> tuple[int, dict[str, Any]]:
        """One request of the HTTP endpoint. Gives the status and the JSON:API body.

        ``POST`` with ``{"action": "cancel", "id": ...}`` and ``Authorization: Bearer <token>``.
        """
        if method != "POST":
            return _refuse(405)
        token = authorization[7:] if authorization.startswith("Bearer ") else None
        user = await self.server.authenticate(token)
        if user is None:
            return _refuse(401)
        if len(body) > MAX_BODY:
            return _refuse(413)
        try:
            asked = json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            return _refuse(400)
        if not isinstance(asked, dict) or asked.get("action") not in ACTIONS:
            return _refuse(400)
        id = asked.get("id")
        if not isinstance(id, str) or not id:
            return _refuse(400)
        response = await self.get(id)
        if response is None:
            return _refuse(404)
        if not await self.can_cancel(user, response):
            return _refuse(403)
        await self.cancel(id)
        return 200, {"data": await self.get(id) or response}

    def stop(self) -> None:
        """Removes the snapshot provider."""
        self._stop()

    def new_id(self) -> str:
        """A new id for a response."""
        return str(self._make_id())

    # For the responses.

    def timestamp(self) -> str:
        at = datetime.datetime.fromtimestamp(self.time(), datetime.UTC)
        return at.isoformat(timespec="milliseconds").replace("+00:00", "Z")

    async def cancel_asked(self, id: str) -> bool:
        return bool(await call(self._store.cancelled, id))

    def closed(self, id: str) -> None:
        self._open.pop(id, None)

    async def publish(self, response: Resource, rooms: list[str], delta: str | None) -> None:
        """Stores the response, and sends a message: the whole text, or only ``delta``."""
        finished = response["attributes"]["state"] != "streaming"
        await call(self._store.save, response, rooms, self.time() + self._keep if finished else None)
        sent = copy.deepcopy(response)
        if delta is not None:
            sent["attributes"].update(text=None, delta=delta)
        # A copy for each room, because the feed log of the server keeps the document.
        for name in rooms:
            await self.server.publish(name, {"data": copy.deepcopy(sent)})

    async def _snapshot(self, name: str, user: Any) -> list[dict[str, Any]]:
        return [{"data": found} for found in await call(self._store.list, name, self.time())]

    @contextlib.contextmanager
    def span(self, id: str, init: dict[str, Any]) -> Any:
        """A span for the work of a response, with the names of the GenAI conventions.

        The block gets a function for the end: it puts the state and the numbers on the span.
        The span never has the text of the response.
        """
        if not self._otel:
            yield lambda attributes: None
            return
        model = init.get("model")
        given = init.pop("traceparent", None)
        context = self._otel.propagate.extract({"traceparent": given}) if given else None
        attributes = {"gen_ai.operation.name": "chat", "dovetail.ai.id": id}
        if self._provider:
            attributes["gen_ai.provider.name"] = self._provider
        if model:
            attributes["gen_ai.request.model"] = str(model)
        tracer = self._otel.trace.get_tracer("dovetail")
        name = f"chat {model}" if model else "chat"
        # The span records an error that goes through it, and sets its status.
        with tracer.start_as_current_span(name, context=context, attributes=attributes) as span:

            def describe(final: dict[str, Any]) -> None:
                span.set_attribute("dovetail.ai.state", final["state"])
                if final["stopReason"]:
                    span.set_attribute("gen_ai.response.finish_reasons", [final["stopReason"]])
                usage = final["usage"] or {}
                if usage.get("inputTokens") is not None:
                    span.set_attribute("gen_ai.usage.input_tokens", usage["inputTokens"])
                if usage.get("outputTokens") is not None:
                    span.set_attribute("gen_ai.usage.output_tokens", usage["outputTokens"])

            yield describe

    def _active_trace(self) -> str | None:
        if not self._otel:
            return None
        carrier: dict[str, str] = {}
        self._otel.propagate.inject(carrier)
        return carrier.get("traceparent")


def _refuse(status: int) -> tuple[int, dict[str, Any]]:
    return status, {"errors": [{"status": str(status), "title": _TITLES[status]}]}


def _opentelemetry() -> Any:
    try:
        from opentelemetry import propagate, trace
    except ImportError:
        return None
    import types

    return types.SimpleNamespace(propagate=propagate, trace=trace)
