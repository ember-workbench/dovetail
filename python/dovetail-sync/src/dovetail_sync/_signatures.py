"""The signatures of the webhooks: the one of the outbox, and the verifiers of the inbox. Internal.

``dovetail_sync.webhooks`` gives the public names.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
from collections.abc import Callable, Iterable, Mapping
from typing import Any

Verifier = Callable[[Mapping[str, str], str, float], "dict[str, Any] | None"]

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


def _has(given: Iterable[str], expected: str) -> bool:
    """True when one of the signatures of a header is the expected one."""
    return any(_same(one, expected) for one in given)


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
        if not _has(given.split(), expected):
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


def _stripe_parts(header: str) -> tuple[str | None, list[str]]:
    """The time and the ``v1`` signatures of a ``Stripe-Signature`` header."""
    pairs = [part.split("=", 1) for part in header.split(",") if "=" in part]
    timestamp = next((value for name, value in pairs if name == "t"), None)
    return timestamp, [value for name, value in pairs if name == "v1"]


def stripe(secret: str, *, tolerance: float = 300) -> Verifier:
    """The verifier for Stripe: ``Stripe-Signature``, and the ``id`` and ``type`` of the event."""

    def verify(headers: Mapping[str, str], body: str, now: float) -> dict[str, Any] | None:
        timestamp, given = _stripe_parts(headers.get("stripe-signature", ""))
        if not given or not _in_time(timestamp, now, tolerance):
            return None
        signed = f"{timestamp}.{body}".encode()
        expected = hmac.new(secret.encode("utf-8"), signed, hashlib.sha256).hexdigest()
        if not _has(given, expected):
            return None
        event = _fields(body)
        return {"id": event["id"], "event": event.get("type")} if "id" in event else None

    return verify
