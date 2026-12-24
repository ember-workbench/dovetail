"""The two things that an app needs when a relay holds its connections (ADR 0032).

A relay is a second process that runs the Dovetail server, as ``dovetail_fastapi.relay``. The
app can be on a server that cannot hold a connection, as a WSGI server. This module has no
dependency, so that app can use it::

    from dovetail_sync.relay import RelayClient, sign_token

    token = sign_token({"id": str(user.pk), "name": user.name}, SECRET)  # for getToken() of the client
    relay = RelayClient("http://relay.internal:8000", SECRET)
    relay.publish("note:1", {"data": {"type": "note", "id": "1", "attributes": {"title": "One"}}})
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time
import urllib.request
from collections.abc import Callable
from http.client import HTTPException
from typing import Any

__all__ = ["RelayClient", "RelayError", "sign_token", "verify_token"]


def _encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _signature(payload: str, secret: str) -> str:
    return _encode(hmac.new(secret.encode(), payload.encode(), hashlib.sha256).digest())


def sign_token(
    user: dict[str, Any], secret: str, *, ttl: float = 3600, now: Callable[[], float] = time.time
) -> str:
    """A token that carries ``user`` for ``ttl`` seconds. The relay checks it with no call to the app.

    The client can read the user in the token, so put no secret in it. The token is
    ``<payload>.<signature>``: the JSON of the user and the end time, and its HMAC-SHA256.
    """
    if not secret:
        raise ValueError("dovetail: a token needs a secret")
    if not isinstance(user, dict) or user.get("id") in (None, ""):
        raise ValueError("dovetail: the user of a token is a dict with an id")
    claims = {"user": user, "exp": int(now() + ttl)}
    payload = _encode(json.dumps(claims, separators=(",", ":")).encode())
    return f"{payload}.{_signature(payload, secret)}"


def verify_token(token: Any, secret: str, *, now: Callable[[], float] = time.time) -> dict[str, Any] | None:
    """The user of a token from ``sign_token``. None when the token is not valid or its time ended."""
    if not secret or not isinstance(token, str):
        return None
    payload, _, signature = token.partition(".")
    if not hmac.compare_digest(signature.encode(), _signature(payload, secret).encode()):
        return None
    claims = _claims(payload)
    end, user = claims.get("exp"), claims.get("user")
    if not isinstance(end, int) or end <= now():
        return None
    return user if isinstance(user, dict) else None


def _claims(payload: str) -> dict[str, Any]:
    """The claims in the payload of a token. Empty when it is not a JSON object."""
    try:
        claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
    except ValueError:
        return {}
    return claims if isinstance(claims, dict) else {}


class RelayError(Exception):
    """The relay did not take a message: it is down, or it refused the message or the secret."""


class RelayClient:
    """Sends from the app through the relay. It blocks, so it is for sync code.

    ``url`` is the address of the relay, without the path of the Dovetail routes. Keep the
    ``/relay`` routes off the public network.
    """

    def __init__(self, url: str, secret: str, *, timeout: float = 5) -> None:
        if not url.startswith(("http://", "https://")):
            raise ValueError("dovetail: the address of a relay starts with http:// or https://")
        self.url = url.rstrip("/")
        self.secret = secret
        self.timeout = timeout

    def publish(self, room: str, document: dict[str, Any]) -> dict[str, Any]:
        """Sends a JSON:API document to the store feed of a room. Gives ``{"cursor": ...}``."""
        return self._post("publish", {"room": room, "document": document})

    def remove(self, room: str, ref: dict[str, str]) -> dict[str, Any]:
        """Sends the delete of one record to the store feed of a room. Gives ``{"cursor": ...}``."""
        return self._post("remove", {"room": room, "ref": ref})

    def notify(self, user_id: Any, **notification: Any) -> dict[str, Any]:
        """Makes a notification for a user: ``verb``, ``actor``, ``target``, and ``id`` or ``attributes``."""
        return self._post("notify", {"user": str(user_id), **notification})

    def _post(self, route: str, body: dict[str, Any]) -> dict[str, Any]:
        request = urllib.request.Request(
            f"{self.url}/relay/{route}",
            data=json.dumps(body).encode(),
            headers={"Authorization": f"Bearer {self.secret}", "Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                return json.loads(response.read())
        except (OSError, HTTPException, ValueError) as error:
            # No part of the body in the message: it can have the data of a user.
            raise RelayError(
                f"dovetail: the relay did not take the {route}: {type(error).__name__}"
            ) from error
