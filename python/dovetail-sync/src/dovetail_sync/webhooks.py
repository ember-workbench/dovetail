"""Webhook inbox and outbox.

The inbox takes the webhooks of other services: it checks the signature, takes each webhook only
once, and gives it to the handler of the app. The outbox sends the webhooks of the app: it signs
each request, and tries again after a failure. Each delivery is a ``webhook-delivery`` resource
in the store feed, so the members of a room see each one live, on each transport.

::

    hooks = Webhooks(server)
    hooks.source("stripe", verify=stripe(secret), handle=bill)
    hooks.endpoint("crm", url="https://crm.example.com/hooks", secret=secret)
    app = DovetailASGI(server, webhooks=hooks)

    await hooks.send("crm", event="invoice.paid", payload={"id": invoice.id})
"""

from __future__ import annotations

import asyncio
import contextlib
import copy
import json
import re
import time
import uuid
from collections.abc import Callable, Iterator, Mapping
from typing import Any

from ._deliveries import FINISHED as FINISHED
from ._deliveries import TYPE as TYPE
from ._deliveries import MemoryWebhookStore as MemoryWebhookStore
from ._deliveries import Resource, is_due, new_delivery
from ._deliveries import is_public_https_url as is_public_https_url
from ._deliveries import url_label as url_label
from ._deliveries import urllib_http as urllib_http
from ._shared import Answer, answer, iso, refuse, room_names, text_of
from ._signatures import Verifier as Verifier
from ._signatures import github as github
from ._signatures import sign as sign
from ._signatures import standard as standard
from ._signatures import stripe as stripe
from ._tracing import Tracing
from .server import call

ROOM = "webhooks"
STATES = ("pending", "retrying", "delivered", "failed")
ACTIONS = ("retry",)
MAX_REQUEST = 4096
#: The seconds that a claim of a delivery lasts after the most seconds of its attempt.
CLAIM_MARGIN = 60

_TRACEPARENT = re.compile(r"\A[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}\Z")


class Webhooks:
    """The webhook inbox and outbox of a Dovetail server.

    ``rooms``: the rooms that get each delivery. ``backoff``: the wait in seconds before each new
    attempt; a delivery has one more attempt than this list has waits. ``timeout``: the most
    seconds of one attempt. ``keep``: the seconds that a finished delivery stays for a member
    that joins later. ``limit``: the most deliveries that a member that joins a room gets.
    ``max_body``: the most bytes of the body of an inbox webhook. ``can_manage``: a function that
    gets ``(user, delivery)`` and says if the user can ask for one more attempt (default: no user
    can). ``allow_url``: a function that gets a URL and says if the outbox can send to it
    (default: ``is_public_https_url``). ``endpoints``: a function that gives ``{"url", "secret"}``
    for a name that ``endpoint`` did not add. ``scheduler``: a function that gets ``(id, time)``
    and calls ``attempt(id)`` at that time (default: a task of this process). ``http``: a
    function that gets ``(url, headers, body, timeout)`` and gives the HTTP status. ``store``:
    with more than one process, a store that the processes share. ``otel``: the OpenTelemetry
    API, an object with ``trace`` and ``propagate`` (default: the ``opentelemetry`` package, when
    the app has it; None for no traces). The hooks can be coroutine functions.
    """

    # skillsaw-exempt CQ-PARAM: a public constructor, and each parameter is a keyword option of the webhooks
    def __init__(
        self,
        server: Any,
        *,
        store: Any = None,
        rooms: str | list[str] = ROOM,
        clock: Callable[[], float] = time.time,
        id: Callable[[], Any] = uuid.uuid4,
        http: Callable[..., Any] = urllib_http,
        backoff: list[float] | tuple[float, ...] = (5, 30, 300, 1800, 7200),
        timeout: float = 10,
        keep: float = 7 * 86_400,
        limit: int = 100,
        max_body: int = 1_048_576,
        can_manage: Callable[[Any, Resource], Any] | None = None,
        allow_url: Callable[[str], Any] = is_public_https_url,
        endpoints: Callable[[str], Any] | None = None,
        scheduler: Callable[[str, float], Any] | None = None,
        otel: Any = "default",
    ) -> None:
        self.server = server
        self.time = clock
        self.max_body = max_body
        self._store = store or MemoryWebhookStore()
        self._rooms = [rooms] if isinstance(rooms, str) else [str(room) for room in rooms]
        self._make_id = id
        self._http = http
        self._backoff = list(backoff)
        self._timeout = timeout
        self._keep = keep
        self._limit = limit
        self._can_manage = can_manage
        self._allow_url = allow_url
        self._resolve = endpoints
        self._scheduler = scheduler or self._plan
        self._tracing = Tracing(otel)
        self._sources: dict[str, tuple[Verifier, Callable[[dict[str, Any]], Any]]] = {}
        self._endpoints: dict[str, dict[str, str]] = {}
        self._locks: dict[str, asyncio.Lock] = {}
        self._tasks: dict[asyncio.Task[None], float] = {}
        self._stop = server.snapshot(self._snapshot)

    def source(self, name: str, *, verify: Verifier, handle: Callable[[dict[str, Any]], Any]) -> None:
        """Adds a service that sends webhooks to the app.

        ``verify``: ``standard(secret)``, ``github(secret)``, ``stripe(secret)`` or your function.
        ``handle`` is the work of the app for one webhook: it gets a dict with ``id``, ``event``,
        ``body``, ``payload`` and ``delivery``. The delivery fails when it raises.
        """
        if not name or ":" in name:
            raise ValueError("dovetail: a source name has no colon")
        self._sources[name] = (verify, handle)

    def endpoint(self, name: str, *, url: str, secret: str) -> None:
        """Adds a place where the outbox sends. The receiver has the same secret."""
        self._endpoints[name] = {"url": url, "secret": secret}

    async def receive(self, name: str, headers: Mapping[str, str], body: bytes) -> Answer:
        """The inbox: one request of a source. Gives the status and the JSON body.

        It answers 200 when the webhook is kept, also when the handler fails, so the sender does
        not send it again. It answers 401 for a bad signature.
        """
        source = self._sources.get(name)
        if source is None:
            return refuse(404)
        if len(body) > self.max_body:
            return refuse(413)
        try:
            text = body.decode("utf-8")
        except UnicodeDecodeError:
            return refuse(400)
        lower = {str(key).lower(): value for key, value in headers.items()}
        verified = source[0](lower, text, self.time())
        if not verified:
            return refuse(401)
        delivery = new_delivery(
            f"{name}:{verified['id']}",
            direction="in",
            peer=name,
            event=verified.get("event"),
            createdAt=self.timestamp(),
            traceparent=self._trace_of(lower),
        )
        return 200, {"meta": {"duplicate": not await self._take(delivery, text)}}

    # skillsaw-exempt CQ-PARAM: a public method, and the parameters are the fields of a delivery
    async def send(
        self,
        endpoint: str,
        *,
        event: str,
        payload: Any,
        id: Any = None,
        rooms: str | list[str] | None = None,
        traceparent: str | None = None,
    ) -> Resource:
        """The outbox: keeps a delivery, publishes it, and asks the scheduler for the first attempt.

        The receiver gets ``{"type", "timestamp", "data"}``. It does not wait for the attempt.
        """
        id = str(id or self._make_id())
        known = await self._endpoint_of(endpoint)
        delivery = new_delivery(
            id,
            direction="out",
            peer=endpoint,
            event=str(event),
            url=url_label(known["url"]) if known else None,
            maxAttempts=len(self._backoff) + 1,
            createdAt=self.timestamp(),
            traceparent=traceparent or self._tracing.active(),
        )
        body = json.dumps({"type": str(event), "timestamp": self.timestamp(), "data": payload})
        names = room_names(rooms, lambda: self._rooms)
        if not await call(self._store.create, delivery, names, body):
            raise ValueError(f"dovetail: there is a webhook delivery with the id {id}")
        await self._announce(delivery, names)
        await call(self._scheduler, id, self.time())
        return delivery

    async def attempt(self, id: Any, *, manual: bool = False) -> None:
        """One attempt of an outbox delivery: the scheduler calls it.

        An attempt of a finished delivery, or one that comes before its time, does nothing.
        """
        id = str(id)
        async with self._lock_of(id):
            found = await self._loaded(id, "out")
            if found and (manual or is_due(found[0], self.time())):
                again = await self._attempt(*found)
                if again is not None:
                    await call(self._scheduler, id, again)

    async def retry(self, id: Any) -> Resource | None:
        """One more attempt of a delivery now.

        The outbox sends it again, and the inbox runs the handler again when it failed. None when
        there is no such delivery.
        """
        id = str(id)
        found = await call(self._store.load, id)
        if not found:
            return None
        if found[0]["attributes"]["direction"] == "out":
            await self.attempt(id, manual=True)
        else:
            await self._handle(id)
        return await self.get(id)

    async def get(self, id: Any) -> Resource | None:
        found = await call(self._store.load, str(id))
        return found[0] if found else None

    async def resume(self) -> int:
        """Asks the scheduler for the attempts that are due in the store.

        Call it when the process starts, and from a schedule when attempts can be lost. Gives the
        number of deliveries.
        """
        ids = list(await call(self._store.due, self.time()))
        for id in ids:
            await call(self._scheduler, id, self.time())
        return len(ids)

    async def run_due(self) -> int:
        """Makes the attempts that are due in the store, in this call. Gives the number of them.

        For a worker with no scheduler: a command or a job that runs again and again. With a store
        that has ``claim``, more than one worker can run, and one of them makes each attempt.
        """
        made = 0
        for id in list(await call(self._store.due, self.time())):
            if await self._claim(id):
                await self.attempt(id)
                made += 1
        return made

    async def idle(self) -> None:
        """Waits for the attempts of this process that are due now. For tests and for a clean stop."""
        while True:
            now = self.time()
            due = [task for task, at in self._tasks.items() if at <= now and not task.done()]
            if not due:
                return
            await asyncio.gather(*due, return_exceptions=True)

    async def can_manage(self, user: Any, delivery: Resource) -> bool:
        """True when ``user`` can ask for one more attempt of the delivery."""
        return self._can_manage is not None and (await call(self._can_manage, user, delivery)) is True

    async def handle(self, method: str, authorization: str, body: bytes) -> Answer:
        """One request of the manage endpoint. Gives the status and the JSON:API body.

        ``POST`` with ``{"action": "retry", "id": ...}`` and ``Authorization: Bearer <token>``.
        """
        request = (method, authorization, body)
        return await answer(self.server, request, self._answer, actions=ACTIONS, most=MAX_REQUEST)

    def stop(self) -> None:
        """Removes the snapshot provider, and stops the attempts that wait in this process."""
        self._stop()
        for task in list(self._tasks):
            task.cancel()
        self._tasks.clear()

    def timestamp(self) -> str:
        return iso(self.time())

    # Private.

    def _plan(self, id: str, at: float) -> None:
        """The default scheduler: a task of this process. It is lost when the process stops."""

        async def run() -> None:
            wait = at - self.time()
            if wait > 0:
                await asyncio.sleep(wait)
            await self.attempt(id)

        task = asyncio.get_running_loop().create_task(run())
        self._tasks[task] = at
        task.add_done_callback(lambda done: self._tasks.pop(done, None))

    async def _claim(self, id: str) -> bool:
        """True when this worker can make the attempt, and no other worker makes it."""
        claim = getattr(self._store, "claim", None)
        now = self.time()
        return claim is None or bool(await call(claim, id, now, now + self._timeout + CLAIM_MARGIN))

    def _lock_of(self, id: str) -> asyncio.Lock:
        return self._locks.setdefault(id, asyncio.Lock())

    async def _take(self, delivery: Resource, body: str) -> bool:
        """Keeps a webhook, and runs its handler. False when the webhook came before.

        A sender sends a webhook again when it gets no answer in time. The second one does no work.
        """
        if not await call(self._store.create, delivery, self._rooms, body):
            return False
        await self._announce(delivery, self._rooms)
        await self._handle(delivery["id"])
        return True

    async def _loaded(self, id: str, direction: str) -> tuple[Resource, list[str], str] | None:
        """The delivery with its rooms and its body, or None when it does not have this direction."""
        found = await call(self._store.load, id)
        return found if found and found[0]["attributes"]["direction"] == direction else None

    def _trace_of(self, headers: Mapping[str, str]) -> str | None:
        """The trace of the sender, or the trace that is active here."""
        given = headers.get("traceparent", "")
        return given if _TRACEPARENT.match(given) else self._tracing.active()

    async def _answer(self, user: Any, asked: dict[str, Any]) -> Answer:
        id = text_of(asked, "id")
        if id is None:
            return refuse(400)
        delivery = await self.get(id)
        if delivery is None:
            return refuse(404)
        if not await self.can_manage(user, delivery):
            return refuse(403)
        return 200, {"data": await self.retry(id) or delivery}

    async def _endpoint_of(self, name: str) -> dict[str, str] | None:
        found = self._endpoints.get(name)
        if found is None and self._resolve is not None:
            found = await call(self._resolve, name)
        return found

    async def _announce(self, delivery: Resource, rooms: list[str]) -> None:
        # A copy for each room, because the feed log of the server keeps the document.
        for name in rooms:
            await self.server.publish(name, {"data": copy.deepcopy(delivery)})

    async def _publish(self, delivery: Resource, rooms: list[str], body: str) -> None:
        finished = delivery["attributes"]["state"] in FINISHED
        await call(self._store.save, delivery, rooms, body, self.time() + self._keep if finished else None)
        await self._announce(delivery, rooms)

    async def _attempt(self, delivery: Resource, rooms: list[str], body: str) -> float | None:
        """Sends an outbox delivery one time. Gives the time of the next attempt, or None."""
        a = delivery["attributes"]
        a["attempts"] += 1
        started = self.time()
        with self._span(f"webhook send {a['peer']}", delivery) as traced:
            a["status"], a["error"] = await self._post(delivery, body, traced)
            now = self.time()
            again = None
            if a["error"] is not None and a["attempts"] <= len(self._backoff):
                again = now + self._backoff[a["attempts"] - 1]
            a["durationMs"] = round((now - started) * 1000)
            if again is not None:
                a.update(state="retrying", nextAttemptAt=iso(again), finishedAt=None)
            else:
                state = "delivered" if a["error"] is None else "failed"
                a.update(state=state, nextAttemptAt=None, finishedAt=iso(now))
            await self._publish(delivery, rooms, body)
        return again

    async def _post(self, delivery: Resource, body: str, traced: bool) -> tuple[int | None, str | None]:
        """One request of the outbox. Gives the HTTP status and the message of the error."""
        try:
            endpoint = await self._endpoint_of(delivery["attributes"]["peer"])
            refusal = await self._refusal(endpoint)
            if refusal or not endpoint:
                return None, refusal
            headers = self._headers(delivery, endpoint["secret"], body, traced)
            status = int(await call(self._http, str(endpoint["url"]), headers, body, self._timeout))
        except TimeoutError:
            return None, f"No answer in {self._timeout:g} seconds"
        except Exception as error:
            # The message only: a traceback can show paths and data of the server.
            return None, str(error)
        return status, None if 200 <= status <= 299 else f"HTTP {status}"

    async def _refusal(self, endpoint: dict[str, str] | None) -> str | None:
        """Why the outbox does not send to an endpoint, or None when it sends."""
        if not endpoint:
            return "There is no endpoint with this name"
        url = str(endpoint["url"])
        if url_label(url) is None:
            return "The URL of the endpoint is not valid"
        return None if await call(self._allow_url, url) else "The URL is not allowed"

    def _headers(self, delivery: Resource, secret: str, body: str, traced: bool) -> dict[str, str]:
        seconds = int(self.time())
        id = delivery["id"]
        headers = {
            "content-type": "application/json",
            "webhook-id": id,
            "webhook-timestamp": str(seconds),
            "webhook-signature": sign(secret=secret, id=id, timestamp=seconds, body=body),
        }
        # In a span, the receiver continues the trace of this attempt.
        trace = self._tracing.active() if traced else delivery["attributes"]["traceparent"]
        return {**headers, "traceparent": trace} if trace else headers

    async def _handle(self, id: str) -> None:
        """Runs the handler of the app for an inbox delivery."""
        async with self._lock_of(id):
            found = await self._loaded(id, "in")
            if not found or found[0]["attributes"]["state"] == "delivered":
                return
            delivery, rooms, body = found
            a = delivery["attributes"]
            a["attempts"] += 1
            started = self.time()
            with self._span(f"webhook receive {a['peer']}", delivery):
                try:
                    await self._run_handler(id, delivery, body)
                    a["state"], a["error"] = "delivered", None
                except Exception as error:
                    a["state"], a["error"] = "failed", str(error)
                a["durationMs"] = round((self.time() - started) * 1000)
                a["finishedAt"] = self.timestamp()
                await self._publish(delivery, rooms, body)

    async def _run_handler(self, id: str, delivery: Resource, body: str) -> None:
        a = delivery["attributes"]
        source = self._sources.get(a["peer"])
        if source is None:
            raise RuntimeError("There is no source with this name")
        try:
            payload = json.loads(body)
        except ValueError:
            payload = None
        webhook = {"id": id.removeprefix(f"{a['peer']}:"), "event": a["event"], "body": body}
        webhook.update(payload=payload, delivery=copy.deepcopy(delivery))
        await call(source[1], webhook)

    async def _snapshot(self, name: str, user: Any) -> list[dict[str, Any]]:
        found = await call(self._store.list, name, self.time(), self._limit)
        return [{"data": delivery} for delivery in found]

    @contextlib.contextmanager
    def _span(self, name: str, delivery: Resource) -> Iterator[bool]:
        """A span that continues the trace of the delivery. The block gets True in a span.

        The span has ids and names only, and never the body of a webhook.
        """
        if not self._tracing.otel:
            yield False
            return
        a = delivery["attributes"]
        attributes = {
            "dovetail.webhook.id": delivery["id"],
            "dovetail.webhook.direction": a["direction"],
            "dovetail.webhook.peer": a["peer"],
            "dovetail.webhook.attempt": a["attempts"],
        }
        if a["event"]:
            attributes["dovetail.webhook.event"] = a["event"]
        with self._tracing.span(name, attributes, **self._tracing.parent(a["traceparent"])) as span:
            try:
                yield True
            finally:
                self._describe(span, a)

    def _describe(self, span: Any, a: dict[str, Any]) -> None:
        """Puts the result of an attempt on its span."""
        span.set_attribute("dovetail.webhook.state", a["state"])
        if a["status"] is not None:
            span.set_attribute("http.response.status_code", a["status"])
        api = self._tracing.otel.trace
        status, code = getattr(api, "Status", None), getattr(api, "StatusCode", None)
        if a["error"] and status and code and hasattr(span, "set_status"):
            span.set_status(status(code.ERROR, a["error"]))
