"""The relay mode: a relay holds the connections, and this project keeps the hooks (ADR 0032).

A project on a WSGI server, as Gunicorn, cannot hold a connection. Run the relay of
``dovetail-fastapi`` next to it, and name it in the settings::

    # settings.py
    DOVETAIL = {
        "AUTHORIZE": "notes.live.authorize",  # (user, room, action): only True allows
        "HANDLE_WRITE": "notes.live.handle_write",
        "RELAY": {"URL": "http://relay.internal:8000", "SECRET": env("DOVETAIL_SECRET")},
    }

    # urls.py
    urlpatterns = [path("dovetail-hooks/", include("dovetail_django.relay"))]

The relay calls the hook routes of this module. ``publish``, ``remove`` and ``notify`` of
``dovetail_django``, and the model decorators, then send through the relay. ``token_for`` signs
the token that the client gives in ``getToken()``. A hook gets the user as the dict of the token.
"""

from __future__ import annotations

import hmac
import json
from collections.abc import Callable
from typing import Any

from asgiref.sync import async_to_sync
from django.core.exceptions import ImproperlyConfigured
from django.http import HttpRequest, HttpResponse, JsonResponse
from django.urls import path
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_POST
from dovetail_sync.relay import RelayClient, sign_token

from . import conf

__all__ = ["client", "send", "setting", "token_for", "urlpatterns"]


def setting() -> dict[str, Any] | None:
    """``settings.DOVETAIL["RELAY"]``, checked. None when the project has no relay."""
    given = conf.options().get("RELAY")
    if given is None:
        return None
    if not isinstance(given, dict) or not given.get("URL") or not given.get("SECRET"):
        raise ImproperlyConfigured('settings.DOVETAIL["RELAY"] needs "URL" and "SECRET".')
    return given


def _required() -> dict[str, Any]:
    given = setting()
    if given is None:
        raise ImproperlyConfigured('Set settings.DOVETAIL["RELAY"] to use a relay.')
    return given


def client() -> RelayClient:
    """The client of the relay of the settings."""
    given = _required()
    return RelayClient(given["URL"], given["SECRET"], timeout=given.get("TIMEOUT", 5))


def send(name: str, *args: Any, **kwargs: Any) -> Any:
    """``publish``, ``remove`` or ``notify`` through the relay. It gives what the server method gives."""
    result = getattr(client(), name)(*args, **kwargs)
    return result["notification" if name == "notify" else "cursor"]


def token_for(user: Any, *, ttl: float = 3600, **claims: Any) -> str:
    """The token of a user for ``getToken()`` of the client. The relay checks it with the secret.

    ``user`` is a model instance or a dict with an ``id``. The hooks get the dict, with the
    ``claims``. The client can read the token, so put no secret in it.
    """
    payload = dict(user) if isinstance(user, dict) else {"id": str(user.pk)}
    return sign_token({**payload, **claims}, _required()["SECRET"], ttl=ttl)


def _hook(name: str) -> Callable[..., Any] | None:
    value = conf.options().get(name)
    return None if value is None else conf._load(value)


def _run(hook: Callable[..., Any], *args: Any) -> Any:
    # A sync hook runs here, in the thread of the request, so it can use the ORM.
    return async_to_sync(hook)(*args) if conf._is_async(hook) else hook(*args)


def _route(
    keys: tuple[str, ...], view: Callable[[dict[str, Any]], dict[str, Any]]
) -> Callable[..., HttpResponse]:
    """A hook route: a POST of a JSON object with ``keys``, with the secret of the relay."""

    @csrf_exempt
    @require_POST
    def checked(request: HttpRequest) -> HttpResponse:
        given = conf.options().get("RELAY")
        secret = given.get("SECRET") if isinstance(given, dict) else None
        sent = request.headers.get("Authorization", "").encode()
        if not secret or not hmac.compare_digest(sent, f"Bearer {secret}".encode()):
            return HttpResponse(status=401)
        try:
            body = json.loads(request.body)
        except ValueError:
            return HttpResponse(status=400)
        if not isinstance(body, dict) or any(key not in body for key in keys):
            return HttpResponse(status=400)
        return JsonResponse(view(body))

    return checked


def _authenticate(body: dict[str, Any]) -> dict[str, Any]:
    hook = _hook("AUTHENTICATE")
    user = _run(hook, body["token"]) if hook else None
    # A model instance is not JSON, so the relay gets its id.
    return {"user": {"id": str(user.pk)} if hasattr(user, "pk") else user}


def _authorize(body: dict[str, Any]) -> dict[str, Any]:
    hook = _hook("AUTHORIZE")
    # The relay cannot see a missing hook, so no hook refuses.
    return {"allow": bool(hook) and _run(hook, body["user"], body["room"], body["action"]) is True}


def _write(body: dict[str, Any]) -> dict[str, Any]:
    hook = _hook("HANDLE_WRITE")
    return (_run(hook, body) if hook else None) or {"ok": True}


urlpatterns = [
    path("authenticate", _route(("token",), _authenticate)),
    path("authorize", _route(("user", "room", "action"), _authorize)),
    path("write", _route((), _write)),
]
