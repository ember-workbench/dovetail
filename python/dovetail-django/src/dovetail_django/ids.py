"""The JSON:API type and identifier of a model instance."""

from __future__ import annotations

import re
from collections.abc import Mapping
from typing import Any

from django.db import models

__all__ = ["identifier", "type_of"]


def type_of(instance: models.Model) -> str:
    """The JSON:API type of a model: its class name in kebab case (`BlogPost` gives `blog-post`)."""
    name = re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1-\2", type(instance).__name__)
    return re.sub(r"([a-z\d])([A-Z])", r"\1-\2", name).lower()


def identifier(value: Any) -> dict[str, Any]:
    """The JSON:API identifier of a model instance, or a copy of an identifier."""
    if isinstance(value, models.Model):
        return {"type": type_of(value), "id": str(value.pk)}
    if isinstance(value, Mapping):
        return {str(key): item for key, item in value.items()}
    raise TypeError("dovetail: an actor or a target is a model instance or a JSON:API identifier")
