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
import base64
import binascii
import contextlib
import copy
import datetime
import hashlib
import hmac
import json
import re
import time
import urllib.error
import urllib.request
import uuid
from collections.abc import Callable, Iterator, Mapping
from typing import Any
from urllib.parse import urlsplit

from .server import call

TYPE = "webhook-delivery"
ROOM = "webhooks"
STATES = ("pending", "retrying", "delivered", "failed")
FINISHED = ("delivered", "failed")
ACTIONS = ("retry",)
MAX_REQUEST = 4096

Resource = dict[str, Any]
Verifier = Callable[[Mapping[str, str], str, float], "dict[str, Any] | None"]

_TITLES = {400: "Bad request", 401: "Unauthorized", 403: "Forbidden", 404: "Not found"}
_TITLES.update({405: "Method not allowed", 413: "Content too large"})
_TRACEPARENT = re.compile(r"\A[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}\Z")
_LOCAL = re.compile(r"(\A|\.)(localhost|local|internal|lan|home|intranet)\Z")


def is_public_https_url(url: str) -> bool:
    """The default rule of the outbox: a public ``https`` URL with a host name.

    An IP address, ``localhost`` and a local name are refused, so a URL of a customer cannot
    reach your network. The rule reads the name only: it does not look the name up.
    """
    try:
        parts = urlsplit(url)
        host = (parts.hostname or "").lower()
    except ValueError:
        return False
    if parts.scheme != "https" or not host:
        return False
    if ":" in host or re.fullmatch(r"[\d.]+", host) or "." not in host:
        return False
    return not _LOCAL.search(host)


def url_label(url: Any) -> str | None:
    """A URL for a person to read: no query, no fragment, no user and no password."""
    try:
        parts = urlsplit(str(url))
        host, port = parts.hostname, parts.port
    except ValueError:
        return None
    if parts.scheme not in ("http", "https") or not host:
        return None
    default = {"http": 80, "https": 443}[parts.scheme]
    place = host if port in (None, default) else f"{host}:{port}"
    return f"{parts.scheme}://{place}{parts.path or '/'}"


# The signatures. The outbox signs each request as the Standard Webhooks specification says
# (https://www.standardwebhooks.com). A verifier gets the headers (names in lower case), the
# body as it came and the time in seconds. It gives ``{"id", "event"}``, or None to refuse.


def _key(secret: str) -> bytes:
    """The key bytes of a secret: the Base64 part after ``whsec_``, or the text itself."""
    if secret.startswith("whsec_"):
        try:
            return base64.b64decode(secret[6:], validate=True)
        except (binascii.Error, ValueError):
            pass
    return secret.encode("utf-8")


def sign(*, secret: str, id: str, timestamp: int, body: str) -> str:
    """The value of the ``webhook-signature`` header.

    ``v1,<Base64 of HMAC-SHA256 of "id.timestamp.body">``. ``timestamp`` is in seconds.
    """
    digest = hmac.new(_key(secret), f"{id}.{timestamp}.{body}".encode(), hashlib.sha256).digest()
    return "v1," + base64.b64encode(digest).decode("ascii")


def _in_time(timestamp: Any, now: float, tolerance: float) -> bool:
    return (
        isinstance(timestamp, str)
        and timestamp.isascii()
        and timestamp.isdigit()
        and (abs(int(now) - int(timestamp)) <= tolerance)
    )


def _same(left: str, right: str) -> bool:
    return hmac.compare_digest(left.encode("utf-8"), right.encode("utf-8"))


def _fields(body: str) -> dict[str, str]:
    """The ``id`` and the ``type`` of a JSON body, when it has them as text."""
    try:
        parsed = json.loads(body)
    except ValueError:
        return {}
    if not isinstance(parsed, dict):
        return {}
    return {key: parsed[key] for key in ("id", "type") if isinstance(parsed.get(key), str)}


def standard(secret: str, *, tolerance: float = 300) -> Verifier:
    """The verifier for a sender that follows Standard Webhooks, as the outbox of Dovetail does.

    ``tolerance``: the most seconds between the time of the signature and now.
    """

    def verify(headers: Mapping[str, str], body: str, now: float) -> dict[str, Any] | None:
        id, timestamp, given = (headers.get(f"webhook-{name}") for name in ("id", "timestamp", "signature"))
        if not id or not given or not _in_time(timestamp, now, tolerance):
            return None
        expected = sign(secret=secret, id=id, timestamp=int(timestamp or 0), body=body)
        # The header can have more than one signature, while the sender changes its secret.
        if not any(_same(one, expected) for one in given.split()):
            return None
        return {"id": id, "event": _fields(body).get("type")}

    return verify


def github(secret: str) -> Verifier:
    """The verifier for GitHub: ``X-Hub-Signature-256``, ``X-GitHub-Delivery``, ``X-GitHub-Event``."""

    def verify(headers: Mapping[str, str], body: str, now: float) -> dict[str, Any] | None:
        given, id = headers.get("x-hub-signature-256"), headers.get("x-github-delivery")
        if not given or not id:
            return None
        digest = hmac.new(secret.encode("utf-8"), body.encode("utf-8"), hashlib.sha256).hexdigest()
        if not _same(given, f"sha256={digest}"):
            return None
        return {"id": id, "event": headers.get("x-github-event")}

    return verify


def stripe(secret: str, *, tolerance: float = 300) -> Verifier:
    """The verifier for Stripe: ``Stripe-Signature``, and the ``id`` and ``type`` of the event."""

    def verify(headers: Mapping[str, str], body: str, now: float) -> dict[str, Any] | None:
        parts = [part.split("=", 1) for part in headers.get("stripe-signature", "").split(",")]
        pairs = [part for part in parts if len(part) == 2]
        timestamp = next((value for name, value in pairs if name == "t"), None)
        given = [value for name, value in pairs if name == "v1"]
        if not given or not _in_time(timestamp, now, tolerance):
            return None
        signed = f"{timestamp}.{body}".encode()
        expected = hmac.new(secret.encode("utf-8"), signed, hashlib.sha256).hexdigest()
        if not any(_same(one, expected) for one in given):
            return None
        event = _fields(body)
        return {"id": event["id"], "event": event.get("type")} if "id" in event else None

    return verify


def _seconds(timestamp: str) -> float:
    return datetime.datetime.fromisoformat(timestamp.replace("Z", "+00:00")).timestamp()


def is_due(delivery: Resource, now: float) -> bool:
    """True for an outbox delivery that waits for an attempt at ``now`` or before."""
    a = delivery["attributes"]
    if a["direction"] != "out" or a["state"] in FINISHED:
        return False
    # A clock in seconds has a small error at this size: a microsecond is the tolerance.
    return a["nextAttemptAt"] is None or _seconds(a["nextAttemptAt"]) <= now + 1e-6


class MemoryWebhookStore:
    """The deliveries in the memory of one process. For one process, and for tests.

    A store has ``create(delivery, rooms, body)`` (False, and nothing kept, when a delivery with
    the id is there: the inbox uses that to take a webhook only once, so it must be atomic),
    ``save(delivery, rooms, body, expires_at)``, ``load(id)`` (gives ``(delivery, rooms, body)``
    or None), ``list(room, now, limit)`` (the newest deliveries of a room that are not expired,
    the oldest first) and ``due(now)`` (the ids of the outbox deliveries that wait for an
    attempt). The methods can be coroutine functions. The times are seconds.
    """

    def __init__(self) -> None:
        self._entries: dict[str, tuple[Resource, list[str], str, float | None]] = {}

    def create(self, delivery: Resource, rooms: list[str], body: str) -> bool:
        if delivery["id"] in self._entries:
            return False
        self._entries[delivery["id"]] = (copy.deepcopy(delivery), list(rooms), body, None)
        return True

    def save(self, delivery: Resource, rooms: list[str], body: str, expires_at: float | None) -> None:
        self._entries[delivery["id"]] = (copy.deepcopy(delivery), list(rooms), body, expires_at)

    def load(self, id: str) -> tuple[Resource, list[str], str] | None:
        entry = self._entries.get(id)
        return (copy.deepcopy(entry[0]), list(entry[1]), entry[2]) if entry else None

    def list(self, room: str, now: float, limit: int) -> list[Resource]:
        for id in [id for id, entry in self._entries.items() if entry[3] is not None and entry[3] <= now]:
            del self._entries[id]
        found = [entry[0] for entry in self._entries.values() if room in entry[1]]
        return [copy.deepcopy(delivery) for delivery in found[-limit:]] if limit > 0 else []

    def due(self, now: float) -> list[str]:
        return [id for id, entry in self._entries.items() if is_due(entry[0], now)]


def _post(url: str, headers: dict[str, str], body: str, timeout: float) -> int:
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args: Any, **kwargs: Any) -> None:
            return None

    opener = urllib.request.build_opener(NoRedirect)
    asked = urllib.request.Request(url, data=body.encode("utf-8"), headers=headers, method="POST")
    try:
        with opener.open(asked, timeout=timeout) as answer:
            return int(answer.status)
    except urllib.error.HTTPError as error:
        return int(error.code)


async def urllib_http(url: str, headers: dict[str, str], body: str, timeout: float) -> int:
    """Sends one request with the standard library, in a thread. Gives the HTTP status.

    It does not follow a redirect. An app with ``httpx`` or ``aiohttp`` gives its own function.
    """
    return await asyncio.wait_for(asyncio.to_thread(_post, url, headers, body, timeout), timeout + 1)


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
        self._otel = _opentelemetry() if otel == "default" else otel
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

    async def receive(self, name: str, headers: Mapping[str, str], body: bytes) -> tuple[int, dict[str, Any]]:
        """The inbox: one request of a source. Gives the status and the JSON body.

        It answers 200 when the webhook is kept, also when the handler fails, so the sender does
        not send it again. It answers 401 for a bad signature.
        """
        source = self._sources.get(name)
        if source is None:
            return _refuse(404)
        if len(body) > self.max_body:
            return _refuse(413)
        try:
            text = body.decode("utf-8")
        except UnicodeDecodeError:
            return _refuse(400)
        lower = {str(key).lower(): value for key, value in headers.items()}
        verified = source[0](lower, text, self.time())
        if not verified:
            return _refuse(401)
        id = f"{name}:{verified['id']}"
        given = lower.get("traceparent", "")
        trace = given if _TRACEPARENT.match(given) else self._active_trace()
        delivery = self._resource(id, "in", name, verified.get("event"), None, 1, trace)
        # A sender sends a webhook again when it gets no answer in time. The second one does no work.
        if not await call(self._store.create, delivery, self._rooms, text):
            return 200, {"meta": {"duplicate": True}}
        await self._announce(delivery, self._rooms)
        await self._handle(id)
        return 200, {"meta": {"duplicate": False}}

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
        label = url_label(known["url"]) if known else None
        most = len(self._backoff) + 1
        delivery = self._resource(
            id, "out", endpoint, str(event), label, most, traceparent or self._active_trace()
        )
        body = json.dumps({"type": str(event), "timestamp": self.timestamp(), "data": payload})
        names = (
            self._rooms if rooms is None else [rooms] if isinstance(rooms, str) else [str(r) for r in rooms]
        )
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
            found = await call(self._store.load, id)
            if not found or found[0]["attributes"]["direction"] != "out":
                return
            delivery, rooms, body = found
            a = delivery["attributes"]
            if not manual and not is_due(delivery, self.time()):
                return
            a["attempts"] += 1
            started = self.time()
            with self._span(f"webhook send {a['peer']}", delivery) as traced:
                a["status"], a["error"] = await self._post(delivery, body, traced)
                now = self.time()
                wait = self._backoff[a["attempts"] - 1] if a["attempts"] <= len(self._backoff) else None
                a["durationMs"] = round((now - started) * 1000)
                a["state"] = "delivered" if a["error"] is None else "failed" if wait is None else "retrying"
                retrying = a["state"] == "retrying" and wait is not None
                a["nextAttemptAt"] = _iso(now + wait) if retrying and wait is not None else None
                a["finishedAt"] = _iso(now) if a["state"] in FINISHED else None
                await self._publish(delivery, rooms, body)
            if retrying and wait is not None:
                await call(self._scheduler, id, now + wait)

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

        For a worker with no scheduler: a command or a job that runs again and again.
        """
        ids = list(await call(self._store.due, self.time()))
        for id in ids:
            await self.attempt(id)
        return len(ids)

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

    async def handle(self, method: str, authorization: str, body: bytes) -> tuple[int, dict[str, Any]]:
        """One request of the manage endpoint. Gives the status and the JSON:API body.

        ``POST`` with ``{"action": "retry", "id": ...}`` and ``Authorization: Bearer <token>``.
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
        id = asked.get("id")
        if not isinstance(id, str) or not id:
            return _refuse(400)
        delivery = await self.get(id)
        if delivery is None:
            return _refuse(404)
        if not await self.can_manage(user, delivery):
            return _refuse(403)
        return 200, {"data": await self.retry(id) or delivery}

    def stop(self) -> None:
        """Removes the snapshot provider, and stops the attempts that wait in this process."""
        self._stop()
        for task in list(self._tasks):
            task.cancel()
        self._tasks.clear()

    def timestamp(self) -> str:
        return _iso(self.time())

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

    def _lock_of(self, id: str) -> asyncio.Lock:
        return self._locks.setdefault(id, asyncio.Lock())

    def _resource(
        self, id: str, direction: str, peer: str, event: Any, url: str | None, most: int, trace: str | None
    ) -> Resource:
        return {
            "type": TYPE,
            "id": id,
            "attributes": {
                "direction": direction,
                "state": "pending",
                "event": event,
                "peer": peer,
                "url": url,
                "attempts": 0,
                "maxAttempts": most,
                "status": None,
                "error": None,
                "createdAt": self.timestamp(),
                "nextAttemptAt": None,
                "finishedAt": None,
                "durationMs": None,
                "traceparent": trace,
            },
        }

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

    async def _post(self, delivery: Resource, body: str, traced: bool) -> tuple[int | None, str | None]:
        """One request of the outbox. Gives the HTTP status and the message of the error."""
        try:
            endpoint = await self._endpoint_of(delivery["attributes"]["peer"])
            if not endpoint:
                return None, "There is no endpoint with this name"
            url = str(endpoint["url"])
            if url_label(url) is None:
                return None, "The URL of the endpoint is not valid"
            if not await call(self._allow_url, url):
                return None, "The URL is not allowed"
            seconds = int(self.time())
            id = delivery["id"]
            headers = {
                "content-type": "application/json",
                "webhook-id": id,
                "webhook-timestamp": str(seconds),
                "webhook-signature": sign(secret=endpoint["secret"], id=id, timestamp=seconds, body=body),
            }
            # In a span, the receiver continues the trace of this attempt.
            trace = self._active_trace() if traced else delivery["attributes"]["traceparent"]
            if trace:
                headers["traceparent"] = trace
            status = int(await call(self._http, url, headers, body, self._timeout))
        except TimeoutError:
            return None, f"No answer in {self._timeout:g} seconds"
        except Exception as error:
            # The message only: a traceback can show paths and data of the server.
            return None, str(error)
        return status, None if 200 <= status <= 299 else f"HTTP {status}"

    async def _handle(self, id: str) -> None:
        """Runs the handler of the app for an inbox delivery."""
        async with self._lock_of(id):
            found = await call(self._store.load, id)
            if not found or found[0]["attributes"]["direction"] != "in":
                return
            delivery, rooms, body = found
            a = delivery["attributes"]
            if a["state"] == "delivered":
                return
            a["attempts"] += 1
            started = self.time()
            with self._span(f"webhook receive {a['peer']}", delivery):
                try:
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
                    a["state"], a["error"] = "delivered", None
                except Exception as error:
                    a["state"], a["error"] = "failed", str(error)
                a["durationMs"] = round((self.time() - started) * 1000)
                a["finishedAt"] = self.timestamp()
                await self._publish(delivery, rooms, body)

    async def _snapshot(self, name: str, user: Any) -> list[dict[str, Any]]:
        found = await call(self._store.list, name, self.time(), self._limit)
        return [{"data": delivery} for delivery in found]

    def _active_trace(self) -> str | None:
        if not self._otel:
            return None
        carrier: dict[str, str] = {}
        self._otel.propagate.inject(carrier)
        return carrier.get("traceparent")

    @contextlib.contextmanager
    def _span(self, name: str, delivery: Resource) -> Iterator[bool]:
        """A span that continues the trace of the delivery. The block gets True in a span.

        The span has ids and names only, and never the body of a webhook.
        """
        if not self._otel:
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
        given = a["traceparent"]
        context = self._otel.propagate.extract({"traceparent": given}) if given else None
        tracer = self._otel.trace.get_tracer("dovetail")
        with tracer.start_as_current_span(name, context=context, attributes=attributes) as span:
            try:
                yield True
            finally:
                span.set_attribute("dovetail.webhook.state", a["state"])
                if a["status"] is not None:
                    span.set_attribute("http.response.status_code", a["status"])
                status = getattr(self._otel.trace, "Status", None)
                code = getattr(self._otel.trace, "StatusCode", None)
                if a["error"] and status and code and hasattr(span, "set_status"):
                    span.set_status(status(code.ERROR, a["error"]))


def _iso(seconds: float) -> str:
    at = datetime.datetime.fromtimestamp(seconds, datetime.UTC)
    return at.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _refuse(status: int) -> tuple[int, dict[str, Any]]:
    return status, {"errors": [{"status": str(status), "title": _TITLES[status]}]}


def _opentelemetry() -> Any:
    try:
        from opentelemetry import propagate, trace
    except ImportError:
        return None
    import types

    return types.SimpleNamespace(propagate=propagate, trace=trace)
