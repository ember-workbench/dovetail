"""The model decorators: the store feed and the notifications from the signals of a model."""

from __future__ import annotations

import json
import re
from collections.abc import Callable, Iterable
from typing import Any

Document = dict[str, Any]


def type_of(model: Any) -> str:
    """The JSON:API type of a model or a record: the class name with dashes, as ``blog-post``."""
    name = (model if isinstance(model, type) else type(model)).__name__
    return re.sub(r"(?<!^)(?=[A-Z])", "-", name).lower()


def identifier(value: Any) -> dict[str, str]:
    """The JSON:API identifier of a record. A dict stays as it is."""
    if isinstance(value, dict):
        return value
    return {"type": type_of(value), "id": str(value.pk)}


def _resolve(record: Any, value: Any) -> Any:
    """A setting of a decorator: the name of an attribute or a method, a function, or a value."""
    if isinstance(value, str) and hasattr(record, value):
        value = getattr(record, value)
        return value() if callable(value) else value
    return value(record) if callable(value) else value


def _many(value: Any) -> list[Any]:
    if value is None:
        return []
    if isinstance(value, str | bytes | dict) or not isinstance(value, Iterable):
        return [value]
    return list(value)


def _camel(name: str) -> str:
    first, *rest = name.split("_")
    return first + "".join(part[:1].upper() + part[1:] for part in rest)


def document_of(record: Any, type: str | None, names: Iterable[str]) -> Document:
    """The document of the allowlist: each attribute as JSON, with a camelCase key."""
    from django.core.serializers.json import DjangoJSONEncoder

    values = {_camel(name): getattr(record, name) for name in names}
    attributes = json.loads(json.dumps(values, cls=DjangoJSONEncoder))
    return {"data": {"type": type or type_of(record), "id": str(record.pk), "attributes": attributes}}


def broadcasts(
    *,
    to: Any,
    type: str | None = None,
    attributes: Iterable[str] | None = None,
    document: Callable[[Any], Document] | None = None,
) -> Callable[[Any], Any]:
    """Sends the record as a JSON:API document to the store feed after each commit, and a delete
    after the delete of the record (ADR 0004).

    ::

        @dovetail_django.broadcasts(to=lambda note: f"note:{note.pk}", attributes=["title", "body"])
        class Note(models.Model): ...

    ``to`` is a room, a list of rooms, the name of an attribute or a method, or a function.
    ``type`` is the JSON:API type (default: the class name, as ``note``). ``attributes`` is the
    allowlist of the attributes to send. ``document`` is a function that makes the document. Give
    one of them: each member of the room gets the document, so the default is not "each field".
    """
    if attributes is None and document is None:
        raise TypeError("broadcasts needs attributes= (an allowlist) or document=")
    names = list(attributes or [])

    def decorate(model: Any) -> Any:
        from django.db import transaction
        from django.db.models.signals import post_delete, post_save

        def rooms(record: Any) -> list[str]:
            return [str(room) for room in _many(_resolve(record, to))]

        def saved(sender: Any, instance: Any, using: str, **_: Any) -> None:
            def send() -> None:
                import dovetail_django

                made = document(instance) if document else document_of(instance, type, names)
                for room in rooms(instance):
                    dovetail_django.publish(room, made)

            # robust: a send that fails, as with a relay that is down, must not fail the request
            # of a save that is already in the database. Django logs the error.
            transaction.on_commit(send, using=using, robust=True)

        def deleted(sender: Any, instance: Any, using: str, **_: Any) -> None:
            # After the delete the record has no primary key, so the rooms and the ref are of now.
            ref = {"type": type or type_of(instance), "id": str(instance.pk)}
            targets = rooms(instance)

            def send() -> None:
                import dovetail_django

                for room in targets:
                    dovetail_django.remove(room, ref)

            transaction.on_commit(send, using=using, robust=True)

        post_save.connect(saved, sender=model, weak=False)
        post_delete.connect(deleted, sender=model, weak=False)
        return model

    return decorate


def notifies(*, to: Any, verb: str, actor: Any, target: Any = None) -> Callable[[Any], Any]:
    """Notifies users after the commit of a new record (ADR 0009).

    ::

        @dovetail_django.notifies(to="recipient", verb="commented", actor="author", target="note")
        class Comment(models.Model): ...

    ``to`` gives a user or users (records or ids). ``actor`` and ``target`` give a record or a
    JSON:API identifier. ``target`` is the record itself by default. Each one is the name of an
    attribute or a method, a function, or a value.
    """

    def decorate(model: Any) -> Any:
        from django.db import transaction
        from django.db.models.signals import post_save

        def saved(sender: Any, instance: Any, created: bool, using: str, **_: Any) -> None:
            if not created:
                return

            def send() -> None:
                import dovetail_django

                options = {
                    "verb": verb,
                    "actor": identifier(_resolve(instance, actor)),
                    "target": identifier(_resolve(instance, target) if target is not None else instance),
                }
                for user in _many(_resolve(instance, to)):
                    dovetail_django.notify(user, **options)

            transaction.on_commit(send, using=using, robust=True)

        post_save.connect(saved, sender=model, weak=False)
        return model

    return decorate
