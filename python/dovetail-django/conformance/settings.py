"""The Django project of the conformance app (packages/conformance/README.md). Tests only: it is
not in the wheel. `serve.py` starts it with Daphne."""

import os
import tempfile
from pathlib import Path

SECRET_KEY = "conformance-only"
DEBUG = False
ALLOWED_HOSTS = ["127.0.0.1", "localhost"]
INSTALLED_APPS = ["dovetail_django"]
ROOT_URLCONF = "conformance.urls"
ASGI_APPLICATION = "conformance.asgi.application"
DATABASES = {
    "default": {
        "ENGINE": "django.db.backends.sqlite3",
        "NAME": os.environ.get(
            "DOVETAIL_CONFORMANCE_DB", str(Path(tempfile.gettempdir()) / "dovetail-django-conformance.sqlite3")
        ),
    }
}
USE_TZ = True
DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"
# One process: the memory cache and the memory channel layer (ADR 0032). The suite sends many
# relays to one channel, so the channels hold more than the default 100 messages.
CACHES = {"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}}
CHANNEL_LAYERS = {"default": {"BACKEND": "channels.layers.InMemoryChannelLayer", "CONFIG": {"capacity": 1000}}}
DOVETAIL = {
    "AUTHENTICATE": "conformance.hooks.authenticate",
    "AUTHORIZE": "conformance.hooks.authorize",
    "HANDLE_WRITE": "conformance.hooks.handle_write",
    "ON_WARNING": "conformance.hooks.quiet",
    "ON_ERROR": "conformance.hooks.on_error",
}
