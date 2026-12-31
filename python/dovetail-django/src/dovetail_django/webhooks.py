"""Webhook inbox and outbox for Django.

::

    # settings.py
    DOVETAIL = {
        "WEBHOOKS": {
            "SOURCES": {"stripe": {"VERIFY": "stripe", "SECRET": secret, "HANDLE": "billing.hooks.paid"}},
            "ENDPOINTS": {"crm": {"URL": "https://crm.example.com/hooks", "SECRET": secret}},
        },
    }

    from dovetail_django import webhooks

    webhooks.send("crm", event="invoice.paid", payload={"id": invoice.pk})

A source sends its webhooks to ``POST /dovetail/webhooks/<source>`` (the ASGI app of
``dovetail_django.asgi`` serves it). The deliveries are in the table ``dovetail_webhooks``
(``manage.py migrate``), so each process has the same deliveries. ``manage.py dovetail_webhooks``
is the worker of the outbox: it makes the attempts that are due. More than one worker can run:
one of them makes each attempt. A delivery is a ``webhook-delivery`` resource in the store feed,
so the members of a room see each one live.

The functions of this module are for sync code (a view, a Celery task, a command). Each has a
twin for async code: ``asend``, ``aretry``, ``aget`` and ``arun_due``.
"""

from __future__ import annotations

import builtins
import datetime
from typing import Any

from django.core.exceptions import ImproperlyConfigured
from django.db import IntegrityError, transaction
from dovetail_sync import webhooks as _sync
from dovetail_sync.webhooks import ACTIONS, ROOM, TYPE, Webhooks

from . import state

__all__ = [
    "ACTIONS",
    "ROOM",
    "TYPE",
    "ModelWebhookStore",
    "aget",
    "aretry",
    "arun_due",
    "asend",
    "get",
    "hub",
    "retry",
    "run_due",
    "send",
    "sweep",
]

Delivery = dict[str, Any]

_SYNC = (
    "dovetail: this function is for sync code. In async code, use its twin: asend, aretry, aget, arun_due."
)
_VERIFIERS = {"standard": _sync.standard, "github": _sync.github, "stripe": _sync.stripe}


def _time(seconds: float | None) -> datetime.datetime | None:
    return None if seconds is None else datetime.datetime.fromtimestamp(seconds, datetime.UTC)


def _columns(delivery: Delivery, body: str) -> dict[str, Any]:
    a = delivery["attributes"]
    at = a["nextAttemptAt"]
    return {
        "direction": a["direction"],
        "state": a["state"],
        "payload": delivery,
        "body": body,
        "next_attempt_at": at and datetime.datetime.fromisoformat(at.replace("Z", "+00:00")),
    }


class _Rows:
    """The queries of the store. They are sync, because ``create`` needs a transaction."""

    def create(self, delivery: Delivery, rooms: builtins.list[str], body: str) -> bool:
        from .models import WebhookDelivery, WebhookDeliveryRoom

        try:
            with transaction.atomic():
                row = WebhookDelivery.objects.create(uid=delivery["id"], **_columns(delivery, body))
                WebhookDeliveryRoom.objects.bulk_create(
                    [WebhookDeliveryRoom(room=room, delivery=row) for room in rooms]
                )
        except IntegrityError:
            return False
        return True

    def save(
        self, delivery: Delivery, rooms: builtins.list[str], body: str, expires_at: float | None
    ) -> None:
        from .models import WebhookDelivery

        columns = {**_columns(delivery, body), "expires_at": _time(expires_at)}
        WebhookDelivery.objects.filter(uid=delivery["id"]).update(**columns)

    def load(self, id: str) -> tuple[Delivery, builtins.list[str], str] | None:
        from .models import WebhookDelivery

        row = WebhookDelivery.objects.filter(uid=id).first()
        if row is None:
            return None
        return row.payload, [found.room for found in row.rooms.order_by("pk")], row.body

    def list(self, room: str, now: float, limit: int) -> builtins.list[Delivery]:
        from django.db.models import Q

        from .models import WebhookDelivery

        rows = WebhookDelivery.objects.filter(rooms__room=room).filter(
            Q(expires_at__isnull=True) | Q(expires_at__gt=_time(now))
        )
        return [row.payload for row in rows.order_by("-pk")[:limit]][::-1]

    def due(self, now: float) -> builtins.list[str]:
        return builtins.list(self._due(now).order_by("pk").values_list("uid", flat=True))

    def claim(self, id: str, now: float, until: float) -> bool:
        # One UPDATE with the condition in it: the database lets only one worker change the row.
        # The resource in the row does not change, so the members of a room do not see a claim.
        return self._due(now).filter(uid=id).update(next_attempt_at=_time(until)) == 1

    @staticmethod
    def _due(now: float) -> Any:
        from django.db.models import Q

        from .models import WebhookDelivery

        rows = WebhookDelivery.objects.filter(direction="out", state__in=("pending", "retrying"))
        return rows.filter(Q(next_attempt_at__isnull=True) | Q(next_attempt_at__lte=_time(now)))


def hub() -> Webhooks:
    """The webhook inbox and outbox of this process (``dovetail_sync.webhooks.Webhooks``).

    ``DOVETAIL["WEBHOOKS"]`` has its options. ``SOURCES``: for each name, ``VERIFY``
    (``"standard"``, ``"github"``, ``"stripe"``, or a verifier or its dotted path), ``SECRET``
    and ``HANDLE`` (a function or its dotted path). ``ENDPOINTS``: for each name, ``URL`` and
    ``SECRET``. ``ENDPOINT``: a function that gives ``{"url", "secret"}`` for a name that
    ``ENDPOINTS`` does not have. ``MANAGE``: ``(user, delivery)`` gives true when the user can ask
    for one more attempt. ``SCHEDULER``: None (default: the worker ``manage.py
    dovetail_webhooks`` makes the attempts), ``"loop"`` (tasks in the event loop, for an app
    with one async process) or a function that gets ``(id, time)``, as a Celery task with an
    ETA. ``STORE``, ``ROOMS``, ``BACKOFF``, ``TIMEOUT``, ``KEEP``, ``LIMIT``, ``MAX_BODY``,
    ``ALLOW_URL`` and ``HTTP`` are the options of ``Webhooks``.
    """
    built = state.built()
    if "webhooks" not in built:
        built["webhooks"] = _make()
    return built["webhooks"]


def _make() -> Webhooks:
    from .conf import _hook, _module

    hooks = {"manage": ("can_manage", _hook), "endpoint": ("endpoints", _hook)}
    arguments, given = _module("WEBHOOKS", ModelWebhookStore, hooks)
    sources = given.pop("sources", None) or {}
    endpoints = given.pop("endpoints", None) or {}
    arguments.update(_scheduler(given.pop("scheduler", None)))
    for setting in ("allow_url", "http"):
        # A None goes on to ``Webhooks``. It does not mean the default: each attempt then fails.
        if given.get(setting) is not None:
            arguments[setting] = _hook(given.pop(setting))
    made = Webhooks(state.module_server(), **arguments, **given)
    for name, source in sources.items():
        _add_source(made, name, source)
    for name, endpoint in endpoints.items():
        made.endpoint(name, url=endpoint["URL"], secret=endpoint["SECRET"])
    return made


def _scheduler(value: Any) -> dict[str, Any]:
    """The scheduler argument for the setting ``SCHEDULER``. No argument for ``"loop"``."""
    from .conf import _hook

    if value == "loop":
        return {}
    # The worker reads the store, so there is nothing to plan.
    return {"scheduler": (lambda id, at: None) if value is None else _hook(value)}


def _add_source(made: Webhooks, name: str, source: dict[str, Any]) -> None:
    from .conf import _hook, _load

    verify = source.get("VERIFY", "standard")
    if isinstance(verify, str) and "." not in verify:
        if verify not in _VERIFIERS:
            made.stop()
            raise ImproperlyConfigured(
                f"settings.DOVETAIL: the VERIFY of the webhook source '{name}' is not known. "
                f"Use one of: {', '.join(sorted(_VERIFIERS))}, or a function."
            )
        verify = _VERIFIERS[verify](source["SECRET"])
    made.source(name, verify=_load(verify), handle=_hook(source["HANDLE"]))


class ModelWebhookStore:
    """The deliveries in the table ``dovetail_webhooks``, so each process has the same deliveries.

    It has the methods of ``dovetail_sync.webhooks.MemoryWebhookStore``, as coroutines: each one
    runs its queries in a thread.
    """

    def __init__(self) -> None:
        from asgiref.sync import sync_to_async

        rows = _Rows()
        for name in ("create", "save", "load", "list", "due", "claim"):
            setattr(self, name, sync_to_async(getattr(rows, name), thread_sensitive=True))


# skillsaw-exempt CQ-PARAM: a public function, and the parameters are the fields of a delivery
async def asend(
    endpoint: str,
    *,
    event: str,
    payload: Any,
    id: Any = None,
    rooms: Any = None,
    traceparent: str | None = None,
) -> Delivery:
    """Keeps a delivery of the outbox, and publishes it. The worker or the scheduler sends it."""
    return await hub().send(
        endpoint, event=event, payload=payload, id=id, rooms=rooms, traceparent=traceparent
    )


async def aretry(id: Any) -> Delivery | None:
    """One more attempt of a delivery now. None when there is no such delivery."""
    return await hub().retry(id)


async def aget(id: Any) -> Delivery | None:
    return await hub().get(id)


async def arun_due() -> int:
    """Makes the attempts that are due, in this call. Gives the number of them."""
    return await hub().run_due()


def send(endpoint: str, **options: Any) -> Delivery:
    """Keeps a delivery of the outbox, and publishes it. The worker or the scheduler sends it."""
    return state.wait(_SYNC, asend, endpoint, **options)


def retry(id: Any) -> Delivery | None:
    """One more attempt of a delivery now. None when there is no such delivery."""
    return state.wait(_SYNC, aretry, id)


def get(id: Any) -> Delivery | None:
    return state.wait(_SYNC, aget, id)


def run_due() -> int:
    """Makes the attempts that are due, in this call. Gives the number of them."""
    return state.wait(_SYNC, arun_due)


def sweep() -> int:
    """Deletes the deliveries of the table that are expired. Gives the number of them."""
    from django.utils import timezone

    from .models import WebhookDelivery

    return (
        WebhookDelivery.objects.filter(expires_at__lte=timezone.now())
        .delete()[1]
        .get(WebhookDelivery._meta.label, 0)
    )
