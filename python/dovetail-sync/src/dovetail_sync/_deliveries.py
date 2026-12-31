"""The webhook deliveries: the resource, its store, the URLs and the HTTP request. Internal.

``dovetail_sync.webhooks`` gives the public names.
"""

from __future__ import annotations

import asyncio
import copy
import datetime
import re
import urllib.error
import urllib.request
from typing import Any
from urllib.parse import urlsplit

TYPE = "webhook-delivery"
FINISHED = ("delivered", "failed")

Resource = dict[str, Any]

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


def new_delivery(id: str, **known: Any) -> Resource:
    """A delivery with no attempt yet. ``known``: the attributes that have a value."""
    attributes = {
        "direction": None,
        "state": "pending",
        "event": None,
        "peer": None,
        "url": None,
        "attempts": 0,
        "maxAttempts": 1,
        "status": None,
        "error": None,
        "createdAt": None,
        "nextAttemptAt": None,
        "finishedAt": None,
        "durationMs": None,
        "traceparent": None,
    }
    return {"type": TYPE, "id": id, "attributes": {**attributes, **known}}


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

    A store that more than one worker reads also has ``claim(id, now, until)``. When the delivery
    is due at ``now``, it is not due again before ``until``, and the answer is True. In each other
    case the answer is False. It must be atomic, so only one worker gets True. ``save`` ends the
    claim. When a worker stops in an attempt, the delivery is due again at ``until``.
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
        self._drop_old(now)
        found = [entry[0] for entry in self._entries.values() if room in entry[1]]
        return [copy.deepcopy(delivery) for delivery in found[-limit:]] if limit > 0 else []

    def _drop_old(self, now: float) -> None:
        old = [id for id, entry in self._entries.items() if entry[3] is not None and entry[3] <= now]
        for id in old:
            del self._entries[id]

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
