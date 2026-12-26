"""Streamed AI responses for Django: the members of a room see the text of a model as it comes.

::

    from dovetail_django import ai

    async def answer(request, chat_id):
        async with ai.astream(rooms=f"chat:{chat_id}", model=MODEL, requester=request.user) as response:
            async with client.messages.stream(model=MODEL, max_tokens=1024, messages=messages) as stream:
                async for text in stream.text_stream:
                    await response.append(text)

The module does not call a model: your code reads the stream of your provider. A response is an
``ai-response`` resource in the store feed, so it works on each transport. The browser stops a
response at ``POST /dovetail/ai`` (the ASGI app of ``dovetail_django.asgi`` serves it). The
responses are in a Django cache, so a worker and a web process see the same responses, and a web
process can stop a response that a worker writes.

``stream``, ``cancel`` and ``get`` are for sync code (a view, a Celery task, a command). Each has
a twin for async code: ``astream``, ``acancel`` and ``aget``.
"""

from __future__ import annotations

import contextlib
import hashlib
import time
from collections.abc import Iterator
from typing import Any

from asgiref.sync import sync_to_async
from dovetail_sync.ai import ACTIONS, STATES, TYPE, Cancelled, Response, Responses, room

from . import state

__all__ = [
    "ACTIONS",
    "STATES",
    "TYPE",
    "CacheAiStore",
    "Cancelled",
    "SyncResponse",
    "acancel",
    "aget",
    "astream",
    "cancel",
    "get",
    "responses",
    "room",
    "stream",
]

_SYNC = "dovetail: this function is for sync code. In async code, use its twin with the `a` prefix."


class CacheAiStore:
    """The responses in a Django cache, so each process sees the same responses.

    The list of the responses of a room is one cache entry, and the store reads and writes it in
    two steps. Two responses that start in the same room at the same instant can lose one of
    them from the list. That response is then absent for a member that joins later, until its
    next message.

    ``expires_in``: the seconds that a response with no end stays in the cache.
    """

    def __init__(self, cache: Any = None, *, expires_in: int = 3600) -> None:
        if cache is None:
            from django.core.cache import caches

            from .conf import options

            cache = caches[options().get("CACHE", "default")]
        self._cache = cache
        self._expires_in = expires_in

    async def save(self, response: dict[str, Any], rooms: list[str], expires_at: float | None) -> None:
        await sync_to_async(self._save, thread_sensitive=False)(response, rooms, expires_at)

    async def load(self, id: str) -> tuple[dict[str, Any], list[str]] | None:
        entry = await sync_to_async(self._cache.get, thread_sensitive=False)(self._key("one", id))
        return (entry["response"], entry["rooms"]) if entry else None

    async def list(self, room: str, now: float) -> list[dict[str, Any]]:
        return await sync_to_async(self._list, thread_sensitive=False)(room, now)

    async def cancel(self, id: str) -> None:
        set_ = sync_to_async(self._cache.set, thread_sensitive=False)
        await set_(self._key("cancel", id), True, self._expires_in)

    async def cancelled(self, id: str) -> bool:
        get_ = sync_to_async(self._cache.get, thread_sensitive=False)
        return bool(await get_(self._key("cancel", id)))

    def _save(self, response: dict[str, Any], rooms: list[str], expires_at: float | None) -> None:
        life = self._expires_in if expires_at is None else max(expires_at - time.time(), 1)
        entry = {"response": response, "rooms": rooms, "expires_at": expires_at}
        self._cache.set(self._key("one", response["id"]), entry, life)
        for name in rooms:
            ids = self._cache.get(self._key("room", name)) or []
            if response["id"] not in ids:
                self._cache.set(self._key("room", name), [*ids, response["id"]], self._expires_in)

    def _list(self, room: str, now: float) -> list[dict[str, Any]]:
        ids = self._cache.get(self._key("room", room)) or []
        entries = self._cache.get_many([self._key("one", id) for id in ids]) if ids else {}
        live = []
        for id in ids:
            entry = entries.get(self._key("one", id))
            if entry is None:
                continue
            if entry["expires_at"] is not None and entry["expires_at"] <= now:
                self._cache.delete(self._key("one", id))
                continue
            live.append(id)
        if len(live) < len(ids):
            self._cache.set(self._key("room", room), live, self._expires_in)
        return [entries[self._key("one", id)]["response"] for id in live]

    def _key(self, kind: str, name: str) -> str:
        # An id or a room name can have characters that a cache refuses.
        return f"dovetail:ai:{kind}:{hashlib.sha256(name.encode('utf-8', 'surrogatepass')).hexdigest()[:40]}"


def responses() -> Responses:
    """The AI responses of this process (``dovetail_sync.ai.Responses``).

    ``DOVETAIL["AI"]`` has its options: ``STORE`` (an object, a class or a dotted path; default:
    ``CacheAiStore``), ``CAN_CANCEL`` (a function or its dotted path: ``(user, response)`` gives
    true when the user can stop the response of another user), ``PROVIDER`` (the provider of the
    model, for the span), ``THROTTLE``, ``KEEP`` and ``MAX_LENGTH``.
    """
    built = state.built()
    if "ai" not in built:
        from .conf import _load, _object, options

        given = {key.lower(): value for key, value in (options().get("AI") or {}).items()}
        store = _object(given.pop("store", None)) or CacheAiStore()
        hook = given.pop("can_cancel", None)
        if hook is not None:
            given["can_cancel"] = _load(hook)
        built["ai"] = Responses(state.module_server(), store=store, **given)
    return built["ai"]


class SyncResponse:
    """A response for sync code: the methods of ``dovetail_sync.ai.Response``, with no ``await``."""

    def __init__(self, response: Response) -> None:
        #: The async response.
        self.response = response
        self.id = response.id

    @property
    def resource(self) -> dict[str, Any]:
        """The response as it is now, with its whole text."""
        return self.response.resource

    @property
    def cancelled(self) -> bool:
        return self.response.cancelled

    def append(self, text: str) -> None:
        """Adds text. Raises ``Cancelled`` when the response is cancelled or too long."""
        state.wait(_SYNC, self.response.append, text)

    def finish(self, *, stop_reason: str | None = None, usage: dict[str, Any] | None = None) -> None:
        state.wait(_SYNC, self.response.finish, stop_reason=stop_reason, usage=usage)

    def fail(self, error: Any) -> None:
        state.wait(_SYNC, self.response.fail, error)

    def cancel(self) -> None:
        state.wait(_SYNC, self.response.cancel)


def astream(**init: Any) -> Any:
    """Starts a response for an ``async with`` block, and finishes it at the end of the block.

    The options are those of ``Responses.start``: ``rooms``, ``model``, ``requester``,
    ``metadata``, ``id`` and ``traceparent``. ``requester`` can be a Django user.
    """
    return responses().stream(**_init(init))


@contextlib.contextmanager
def stream(**init: Any) -> Iterator[SyncResponse]:
    """``astream`` for sync code: a ``with`` block that gets a ``SyncResponse``."""
    owner = responses()
    init = _init(init)
    id = str(init.pop("id", None) or owner.new_id())
    with owner.span(id, init) as describe:
        response = SyncResponse(state.wait(_SYNC, owner.start, id=id, **init))
        try:
            yield response
            response.finish()
        except Cancelled:
            pass
        except BaseException as error:
            response.fail(error)
            raise
        finally:
            describe(response.resource["attributes"])


async def acancel(id: Any) -> bool:
    """Stops a response. False when there is no such response in work."""
    return await responses().cancel(id)


async def aget(id: Any) -> dict[str, Any] | None:
    """A response, with its whole text until now."""
    return await responses().get(id)


def cancel(id: Any) -> bool:
    """Stops a response. False when there is no such response in work."""
    return state.wait(_SYNC, acancel, id)


def get(id: Any) -> dict[str, Any] | None:
    """A response, with its whole text until now."""
    return state.wait(_SYNC, aget, id)


def _init(init: dict[str, Any]) -> dict[str, Any]:
    requester = init.get("requester")
    # A Django user has a key, and the user of the wire has an id.
    if (
        requester is not None
        and not isinstance(requester, dict)
        and getattr(requester, "pk", None) is not None
    ):
        init = {**init, "requester": {"id": str(requester.pk)}}
    return init
