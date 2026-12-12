"""The Django app of Dovetail. Add `"dovetail_django"` to `INSTALLED_APPS`."""

from __future__ import annotations

from django.apps import AppConfig


class DovetailConfig(AppConfig):
    name = "dovetail_django"
    label = "dovetail"
    verbose_name = "Dovetail"
    default_auto_field = "django.db.models.BigAutoField"
