"""A relay: a FastAPI app that holds the connections for an app that cannot (ADR 0032).

The app, as a Django project on a WSGI server, keeps the data and the rules. The relay asks it
for each decision, and the app sends through the relay::

    from dovetail_fastapi.relay import create_relay

    app = create_relay(upstream="http://app.internal:8000/dovetail-hooks", secret=SECRET)
    # uvicorn module:app

With no code: set ``DOVETAIL_UPSTREAM`` and ``DOVETAIL_SECRET``, and run
``uvicorn --factory dovetail_fastapi.relay:from_env``.

The relay sends these requests to the app, as JSON, with ``Authorization: Bearer <secret>``:

- ``POST <upstream>/authorize`` with ``{user, room, action}``. Only ``{"allow": true}`` allows.
- ``POST <upstream>/write`` with ``{user, session, id, room, op}``. The answer is ``{"ok": true}``,
  with a ``document`` or not, or ``{"ok": false, "status": 422, "errors": [...]}``.
- ``POST <upstream>/authenticate`` with ``{token}``, only with ``authenticate="upstream"``. The
  answer is ``{"user": {...}}`` or ``{"user": null}``.

The app sends with ``dovetail_sync.relay.RelayClient``, to ``POST /relay/publish``,
``/relay/remove`` and ``/relay/notify``, with the same header.
"""

from __future__ import annotations

import hmac
import os
import time
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from typing import Any

from dovetail_sync.relay import verify_token
from dovetail_sync.server import Server, user_id_of
from fastapi import APIRouter, Depends, FastAPI, Header, HTTPException
from pydantic import BaseModel

from . import DovetailMiddleware

__all__ = ["create_relay", "from_env"]

#: The most answers of the app that the relay keeps. Above it, the relay starts again from none.
MAX_GRANTS = 10_000


class Publish(BaseModel):
    room: str
    document: dict[str, Any]


class Remove(BaseModel):
    room: str
    ref: dict[str, str]


class Notify(BaseModel):
    user: str
    verb: str
    actor: dict[str, str]
    target: dict[str, str]
    id: str | None = None
    attributes: dict[str, Any] | None = None


class _Upstream:
    """The app behind the relay. Its methods are the hooks of the server."""

    def __init__(self, base: str, bearer: str, client: Any, authorize_ttl: float) -> None:
        self._base = base
        self._bearer = bearer
        self._client = client
        self._ttl = authorize_ttl
        self._grants: dict[tuple[str, str, str], tuple[bool, float]] = {}

    async def _ask(self, route: str, body: dict[str, Any]) -> Any:
        """One request to the app. A failure raises, so the client gets an error, not a refusal."""
        response = await self._client.post(
            f"{self._base}/{route}", json=body, headers={"Authorization": self._bearer}
        )
        response.raise_for_status()
        return response.json()

    async def authenticate(self, token: str | None) -> Any:
        return (await self._ask("authenticate", {"token": token})).get("user")

    async def authorize(self, user: Any, room: str, action: str) -> bool:
        key = ("" if user is None else user_id_of(user), room, action)
        kept = self._grants.get(key)
        if kept and kept[1] > time.monotonic():
            return kept[0]
        answer = await self._ask("authorize", {"user": user, "room": room, "action": action})
        allow = answer.get("allow") is True
        if self._ttl > 0:
            self._keep(key, allow)
        return allow

    def _keep(self, key: tuple[str, str, str], allow: bool) -> None:
        if len(self._grants) >= MAX_GRANTS:
            self._grants.clear()
        self._grants[key] = (allow, time.monotonic() + self._ttl)

    async def handle_write(self, write: dict[str, Any]) -> Any:
        return await self._ask("write", write)


# skillsaw-exempt CQ-PARAM: a public function, and each parameter is a keyword option of the relay
def create_relay(
    *,
    upstream: str,
    secret: str,
    authenticate: str | Callable[[str | None], Any] = "token",
    authorize_ttl: float = 30,
    path: str = "/dovetail",
    client: Any = None,
    timeout: float = 5,
    endpoints: dict[str, Any] | None = None,
    **server_options: Any,
) -> FastAPI:
    """The relay app.

    ``upstream`` is the address of the hook routes of the app. ``secret`` signs the tokens and
    guards the requests in the two directions. ``authenticate`` is ``"token"`` (a token of
    ``dovetail_sync.relay.sign_token``), ``"upstream"`` (the app checks each token) or a hook.
    The relay keeps each answer of ``authorize`` for ``authorize_ttl`` seconds; 0 keeps none.
    ``client`` is a ``httpx2.AsyncClient``. ``endpoints`` are the options of ``DovetailASGI``, and
    ``server_options`` are the options of ``Server``, as ``docs`` and ``notifications``.
    """
    if not secret:
        raise ValueError("dovetail: a relay needs a secret")
    base = upstream.rstrip("/")
    bearer = f"Bearer {secret}"
    owned = None
    if client is None:
        import httpx2

        client = owned = httpx2.AsyncClient(timeout=timeout)
    hooks = _hooks(_Upstream(base, bearer, client, authorize_ttl), authenticate, secret)
    server = Server(**{**hooks, **server_options})
    # No OpenAPI pages: they show the private routes on the public address of the relay.
    app = FastAPI(lifespan=_closing(owned), docs_url=None, redoc_url=None, openapi_url=None)
    app.state.server = server
    _add_routes(app, server, bearer)
    app.add_middleware(DovetailMiddleware, server=server, path=path, **(endpoints or {}))
    return app


def _hooks(
    upstream: _Upstream, authenticate: str | Callable[[str | None], Any], secret: str
) -> dict[str, Any]:
    """The hooks of the server. ``server_options`` can replace ``authorize`` and ``handle_write``."""
    known = {"token": lambda token: verify_token(token, secret), "upstream": upstream.authenticate}
    hook = known.get(authenticate, authenticate)
    if not callable(hook):
        raise ValueError('dovetail: authenticate is "token", "upstream" or a hook')
    return {"authenticate": hook, "authorize": upstream.authorize, "handle_write": upstream.handle_write}


def _closing(client: Any) -> Callable[[FastAPI], Any]:
    """A lifespan that closes the client of the relay. ``None`` closes nothing: the caller has it."""

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        yield
        if client is not None:
            await client.aclose()

    return lifespan


def _add_routes(app: FastAPI, server: Server, bearer: str) -> None:
    """The routes that the app sends to, with the secret, and the health route."""

    def checked(authorization: str | None = Header(None)) -> None:
        if not hmac.compare_digest((authorization or "").encode(), bearer.encode()):
            raise HTTPException(401)

    router = APIRouter(prefix="/relay", dependencies=[Depends(checked)])

    @router.post("/publish")
    async def publish(message: Publish) -> dict[str, str]:
        return {"cursor": await _valid(server.publish(message.room, message.document))}

    @router.post("/remove")
    async def remove(message: Remove) -> dict[str, str]:
        return {"cursor": await _valid(server.remove(message.room, message.ref))}

    @router.post("/notify")
    async def notify(message: Notify) -> dict[str, Any]:
        options = message.model_dump(exclude={"user"}, exclude_none=True)
        return {"notification": await _valid(server.notify(message.user, **options))}

    @app.get("/healthz")
    def healthz() -> dict[str, bool]:
        return {"ok": True}

    app.include_router(router)


async def _valid(work: Any) -> Any:
    """The result of a send. A message that the protocol refuses gets 422."""
    try:
        return await work
    except ValueError as error:
        raise HTTPException(422, str(error)) from error


def from_env() -> FastAPI:
    """The relay of ``DOVETAIL_UPSTREAM``, ``DOVETAIL_SECRET`` and, if set, ``DOVETAIL_AUTHENTICATE``."""
    return create_relay(
        upstream=os.environ["DOVETAIL_UPSTREAM"],
        secret=os.environ["DOVETAIL_SECRET"],
        authenticate=os.environ.get("DOVETAIL_AUTHENTICATE", "token"),
    )
