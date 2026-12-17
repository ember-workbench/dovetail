"""The Django settings of the tests."""

import os
import tempfile

SECRET_KEY = "tests"
USE_TZ = True
INSTALLED_APPS = ["dovetail_django", "tests.app"]
DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"
# The async ORM runs in another thread, so the database is a file and not memory.
DATABASES = {
    "default": {
        "ENGINE": "django.db.backends.sqlite3",
        "NAME": os.path.join(tempfile.mkdtemp(prefix="dovetail-django-"), "tests.sqlite3"),
    }
}
CACHES = {"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}}
CHANNEL_LAYERS = {
    "default": {
        "BACKEND": "channels.layers.InMemoryChannelLayer",
        "CONFIG": {"capacity": 10000},
    },
    "small": {"BACKEND": "channels.layers.InMemoryChannelLayer"},
}
ROOT_URLCONF = "tests.app.urls"
MIGRATION_MODULES = {"app": None}
DOVETAIL = {}
