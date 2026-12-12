"""The model decorators: they send the changes of a model after the commit.

```python
@broadcasts(to=lambda note: f"note:{note.pk}", attributes=["title", "body"])
@notifies(to="recipient", verb="commented", actor="author", target="note")
class Comment(models.Model): ...
```

They do the job of `broadcasts_dovetail` and `notifies_dovetail` of the Rails gem. They use the
signals `post_save` and `post_delete`, and send in `transaction.on_commit`: a transaction that
rolls back sends nothing. A queryset `update()` or `bulk_create()` sends no signal, so it sends
nothing.
"""

from __future__ import annotations

import inspect
import json
from collections.abc import Callable, Iterable, Mapping
from typing import Any, TypeVar

from django.core.serializers.json import DjangoJSONEncoder
from django.db import models, transaction
from django.db.models.signals import post_delete, post_save

import dovetail_django

from .ids import identifier, type_of

__all__ = ["broadcasts", "identifier", "notifies", "type_of"]

M = TypeVar("M", bound=type[models.Model])

# The events of `notifies`.
EVENTS = ("create", "update")


def _camel(name: str) -> str:
    head, *rest = name.split("_")
    return head + "".join(part[:1].upper() + part[1:] for part in rest)


def _json(value: Any) -> Any:
    """The value as JSON gives it: a date as ISO 8601, a decimal and a UUID as a string."""
    return json.loads(json.dumps(value, cls=DjangoJSONEncoder))


def _document(instance: models.Model, type: str | None, names: Iterable[str]) -> dict[str, Any]:
    attributes = {_camel(name): _json(getattr(instance, name)) for name in names}
    return {"data": {"type": type or type_of(instance), "id": str(instance.pk), "attributes": attributes}}


def _resolve(instance: models.Model, value: Any) -> Any:
    """A callable gets the instance. A string names an attribute or a method of the instance."""
    if callable(value) and not isinstance(value, models.Model):
        return value(instance)
    if isinstance(value, str):
        found = getattr(instance, value)
        return found() if inspect.ismethod(found) else found
    return value


def _many(value: Any) -> list[Any]:
    if value is None:
        return []
    if isinstance(value, models.Manager):
        return list(value.all())
    if isinstance(value, (list, tuple, set, frozenset, models.QuerySet)):
        return [item for item in value if item is not None]
    return [value]


def _rooms(instance: models.Model, to: Any) -> list[str]:
    rooms = to(instance) if callable(to) else to
    return [str(room) for room in _many(rooms)]


def broadcasts(
    *,
    to: str | Iterable[str] | Callable[[Any], Any],
    type: str | None = None,
    attributes: Iterable[str] | None = None,
    document: Callable[[Any], Mapping[str, Any]] | None = None,
) -> Callable[[M], M]:
    """Sends the instance as a JSON:API document to the store feed after each commit of a save,
    and a delete after the commit of a delete (ADR 0004).

    `to` is a room, a list of rooms, or a function of the instance that gives them. `type` is the
    JSON:API type (default: the class name in kebab case). `attributes` is the allowlist of the
    fields to send, with camelCase keys. `document` is a function that makes the document. Give
    one of them: each member of the room gets the document, so the default is not "each field".
    """
    if attributes is None and document is None:
        raise ValueError("dovetail: broadcasts needs attributes= (an allowlist) or document=")
    names = list(attributes or [])

    def decorate(model: M) -> M:
        def saved(
            sender: Any, instance: models.Model, raw: bool = False, using: str | None = None, **kwargs: Any
        ) -> None:
            if raw:
                return
            made = dict(document(instance)) if document else _document(instance, type, names)
            rooms = _rooms(instance, to)
            transaction.on_commit(lambda: [dovetail_django.publish(room, made) for room in rooms], using=using)

        def deleted(sender: Any, instance: models.Model, using: str | None = None, **kwargs: Any) -> None:
            # The key goes now: Django sets it to None after the delete.
            ref = {"type": type or type_of(instance), "id": str(instance.pk)}
            rooms = _rooms(instance, to)
            transaction.on_commit(lambda: [dovetail_django.remove(room, ref) for room in rooms], using=using)

        post_save.connect(saved, sender=model, weak=False)
        post_delete.connect(deleted, sender=model, weak=False)
        return model

    return decorate


def notifies(
    *,
    to: Any,
    verb: str,
    actor: Any,
    target: Any = None,
    on: str | Iterable[str] = "create",
) -> Callable[[M], M]:
    """Notifies users after the commit of a save (ADR 0009). By default only a new instance.

    `to` gives a user or a list of users (instances or ids). `actor` and `target` give an instance
    or a JSON:API identifier. `target` is the instance itself by default. Each one is a function
    of the instance, the name of an attribute or a method of the instance, or a value. `on` is
    `"create"`, `"update"` or a list of them.
    """
    events = {on} if isinstance(on, str) else set(on)
    if not events or not events <= set(EVENTS):
        raise ValueError('dovetail: notifies takes on="create", on="update" or a list of them')

    def decorate(model: M) -> M:
        def saved(
            sender: Any,
            instance: models.Model,
            created: bool = False,
            raw: bool = False,
            using: str | None = None,
            **kwargs: Any,
        ) -> None:
            if raw or ("create" if created else "update") not in events:
                return
            users = _many(_resolve(instance, to))
            if not users:
                return
            by = identifier(_resolve(instance, actor))
            about = identifier(_resolve(instance, target) if target is not None else instance)

            def send() -> None:
                for user in users:
                    dovetail_django.notify(user, verb=verb, actor=by, target=about)

            transaction.on_commit(send, using=using)

        post_save.connect(saved, sender=model, weak=False)
        return model

    return decorate
