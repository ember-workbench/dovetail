"""The audit trail for Django: who did what to which record, and when.

::

    from dovetail_django import audit

    @audit.audits()
    class Invoice(models.Model): ...

    MIDDLEWARE = [..., "dovetail_django.audit.ActorMiddleware"]

Each save and each delete of the model makes an event after the commit. The events are in the
database (run ``migrate``), and the members of the audit room of the record get them live. The
events of one record are a hash chain, so a removed or changed event shows.

``record`` is for sync code, and ``arecord`` for async code.
"""

from __future__ import annotations

import contextlib
import contextvars
import json
from collections.abc import Callable, Iterable, Iterator
from typing import Any

from asgiref.sync import iscoroutinefunction, markcoroutinefunction, sync_to_async
from dovetail_sync.audit import REDACTED, TYPE, Conflict, Trail, room, verify

from . import state
from .broadcast import _camel, _many, _resolve, identifier, type_of

__all__ = [
    "REDACTED",
    "TYPE",
    "ActorMiddleware",
    "Conflict",
    "ModelAuditStore",
    "acting",
    "actor",
    "alist",
    "arecord",
    "audits",
    "averify",
    "record",
    "room",
    "trail",
    "verify",
]

Event = dict[str, Any]

_actor: contextvars.ContextVar[Any] = contextvars.ContextVar("dovetail_audit_actor", default=None)


class ModelAuditStore:
    """The audit trail in the tables ``dovetail_audit_events`` and ``dovetail_audit_event_rooms``.

    Each process has the same chains. It has the methods of
    ``dovetail_sync.audit.MemoryAuditStore``, as coroutines. The unique constraint of the chain
    refuses a second event at one place, and the trail then makes the event again.
    """

    async def last(self, target: Any) -> Event | None:
        row = await self._chain(target).order_by("-seq").afirst()
        return row.payload if row else None

    async def append(self, event: Event, rooms: list[str]) -> None:
        await sync_to_async(self._append, thread_sensitive=True)(event, rooms)

    async def list(self, room: str, limit: int = 50, before: str | None = None) -> list[Event]:
        from .models import AuditEvent

        rows = AuditEvent.objects.filter(rooms__room=room)
        if before is not None:
            anchor = await AuditEvent.objects.filter(uid=before).afirst()
            if anchor is None:
                return []
            rows = rows.filter(pk__lt=anchor.pk)
        return [row.payload async for row in rows.order_by("-pk")[: min(max(int(limit), 1), 500)]]

    async def chain(self, target: Any) -> list[Event]:
        return [row.payload async for row in self._chain(target).order_by("seq")]

    def _append(self, event: Event, rooms: list[str]) -> None:
        from django.db import IntegrityError, transaction

        from .models import AuditEvent, AuditEventRoom

        target = event["relationships"]["target"]["data"]
        try:
            with transaction.atomic():
                row = AuditEvent.objects.create(
                    uid=event["id"],
                    target_type=target["type"],
                    target_id=target["id"],
                    seq=event["attributes"]["seq"],
                    payload=event,
                )
                AuditEventRoom.objects.bulk_create(AuditEventRoom(room=name, event=row) for name in rooms)
        except IntegrityError as error:
            raise Conflict from error

    def _chain(self, target: Any) -> Any:
        from .models import AuditEvent

        return AuditEvent.objects.filter(target_type=str(target["type"]), target_id=str(target["id"]))


def trail() -> Trail:
    """The audit trail of this process (``dovetail_sync.audit.Trail``).

    ``DOVETAIL["AUDIT"]`` has its options: ``STORE`` (an object, a class or a dotted path;
    default: ``ModelAuditStore``), ``REDACT`` and ``SNAPSHOT``.
    """
    built = state.built()
    if "audit" not in built:
        from .conf import _load, _module

        arguments, given = _module("AUDIT", ModelAuditStore, {"redact": ("redact", _load)})
        built["audit"] = Trail(state.module_server(), **arguments, **given)
    return built["audit"]


def actor() -> Any:
    """Who does the work now: the actor of the events that the models make. None for the system."""
    return _actor.get()


@contextlib.contextmanager
def acting(who: Any) -> Iterator[None]:
    """Makes ``who`` (a record or a JSON:API identifier) the actor of the events in the block."""
    token = _actor.set(who)
    try:
        yield
    finally:
        _actor.reset(token)


class ActorMiddleware:
    """Makes the user of each request the actor of the events that the request makes.

    Put it after the authentication middleware. A request with no user that is logged in has no
    actor.
    """

    sync_capable = True
    async_capable = True

    def __init__(self, get_response: Callable[[Any], Any]) -> None:
        self.get_response = get_response
        if iscoroutinefunction(get_response):
            markcoroutinefunction(self)

    def __call__(self, request: Any) -> Any:
        user = getattr(request, "user", None)
        who = user if getattr(user, "is_authenticated", False) else None
        if iscoroutinefunction(self.get_response):
            return self._async(request, who)
        with acting(who):
            return self.get_response(request)

    async def _async(self, request: Any, who: Any) -> Any:
        with acting(who):
            return await self.get_response(request)


def _init(action: str, options: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    given = options.get("actor", actor())
    options["actor"] = identifier(given) if given is not None else None
    options["target"] = identifier(options["target"])
    return action, options


async def arecord(action: str, **options: Any) -> Event:
    """Makes an event, stores it and sends it to its rooms.

    The options are those of ``Trail.record``: ``target`` (a record or an identifier), ``actor``
    (default: the actor of ``acting`` or of the middleware), ``changes``, ``summary``,
    ``metadata``, ``rooms`` and ``traceparent``.
    """
    action, options = _init(action, options)
    return await trail().record(action, **options)


def record(action: str, **options: Any) -> Event:
    """``arecord`` for sync code."""
    action, options = _init(action, options)
    refusal = "dovetail_django.audit.record is for sync code. Use arecord in async code."
    return state.wait(refusal, trail().record, action, **options)


async def alist(room: str, limit: int = 50, before: str | None = None) -> list[Event]:
    """The events of a room, the newest first, for a view that loads older events."""
    return await trail().list(room, limit, before)


async def averify(target: Any) -> dict[str, Any]:
    """Checks the hash chain of a record."""
    return await trail().verify(identifier(target))


def _automatic(field: Any) -> bool:
    """True for a field that the database or Django sets: it is never in an event."""
    return field.primary_key or getattr(field, "auto_now", False) or getattr(field, "auto_now_add", False)


def _created(now: dict[str, Any], defaults: dict[str, Any]) -> dict[str, Any]:
    """The changes of a create: the fields that do not have their default value."""
    return {_camel(name): [None, value] for name, value in now.items() if value != defaults.get(name)}


def _changed(now: dict[str, Any], before: dict[str, Any]) -> dict[str, Any]:
    """The changes of an update: the fields that were loaded before and have a new value."""
    return {
        _camel(name): [before[name], value]
        for name, value in now.items()
        if name in before and before[name] != value
    }


# skillsaw-exempt CQ-PARAM: a public decorator, and each parameter is a keyword option of the trail
def audits(
    *,
    only: Iterable[str] | None = None,
    exclude: Iterable[str] = (),
    rooms: Any = None,
    actor: Any = None,
    type: str | None = None,
    metadata: Any = None,
) -> Callable[[Any], Any]:
    """Records an audit event after each commit of a create, an update and a delete of a model.

    ::

        @audit.audits(only=["title", "state"], rooms=lambda note: [f"audit:note:{note.pk}", "team:1"])
        class Note(models.Model): ...

    ``only`` and ``exclude`` pick the fields whose changes go into the events. An update that
    changes none of them makes no event. The primary key and the fields with ``auto_now`` or
    ``auto_now_add`` are never in an event. ``rooms``: default the audit room of the record.
    ``actor``: the name of an attribute or a method, a function, or a value; default the actor of
    ``acting`` or of the middleware. ``type``: the JSON:API type (default: the class name).
    ``metadata``: a dict, or a function that gets the record.
    """
    picked = set(only) if only is not None else None
    dropped = set(exclude)

    def decorate(model: Any) -> Any:
        from django.core.serializers.json import DjangoJSONEncoder
        from django.db import transaction
        from django.db.models.signals import post_delete, post_init, post_save

        def tracked() -> list[Any]:
            return [
                field
                for field in model._meta.concrete_fields
                if not _automatic(field)
                and field.name not in dropped
                and (picked is None or field.name in picked)
            ]

        def values(instance: Any) -> dict[str, Any]:
            # A deferred field is not loaded: reading it would query the database.
            deferred = instance.get_deferred_fields()
            raw = {f.attname: getattr(instance, f.attname) for f in tracked() if f.attname not in deferred}
            return json.loads(json.dumps(raw, cls=DjangoJSONEncoder))

        def defaults() -> dict[str, Any]:
            return {f.attname: f.get_default() for f in tracked()}

        def remember(sender: Any, instance: Any, **_: Any) -> None:
            instance._dovetail_audit = values(instance)

        def send(instance: Any, action: str, changes: dict[str, Any] | None, who: Any, using: str) -> None:
            options = {
                "target": {"type": type or type_of(instance), "id": str(instance.pk)},
                "changes": changes,
                "actor": who,
                "metadata": (_resolve(instance, metadata) if metadata is not None else None) or {},
            }
            if rooms is not None:
                options["rooms"] = [str(name) for name in _many(_resolve(instance, rooms))]
            transaction.on_commit(lambda: record(action, **options), using=using)

        def who_of(instance: Any) -> Any:
            # The actor of now: the commit can run after the block of `acting` ends.
            return _resolve(instance, actor) if actor is not None else _actor.get()

        def saved(sender: Any, instance: Any, created: bool, using: str, **_: Any) -> None:
            now = values(instance)
            before = getattr(instance, "_dovetail_audit", {})
            changes = _created(now, defaults()) if created else _changed(now, before)
            instance._dovetail_audit = now
            if created or changes:
                send(instance, "created" if created else "updated", changes, who_of(instance), using)

        def deleted(sender: Any, instance: Any, using: str, **_: Any) -> None:
            send(instance, "deleted", None, who_of(instance), using)

        post_init.connect(remember, sender=model, weak=False)
        post_save.connect(saved, sender=model, weak=False)
        post_delete.connect(deleted, sender=model, weak=False)
        return model

    return decorate
