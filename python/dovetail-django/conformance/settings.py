"""The Django project of the conformance suite (packages/conformance/README.md).

It uses each part of ``dovetail_django`` that an app with more than one process uses: the
channel layer, the cache feed log and the notifications in the database. In the relay mode
(the end of this file), a relay holds the connections and the project has only the hooks.
"""

import os
import tempfile

SECRET_KEY = "conformance"
DEBUG = False
ALLOWED_HOSTS = ["127.0.0.1", "localhost"]
USE_TZ = True
INSTALLED_APPS = ["dovetail_django"]
ROOT_URLCONF = "conformance.urls"
DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"
DATABASES = {
    "default": {
        "ENGINE": "django.db.backends.sqlite3",
        "NAME": os.path.join(tempfile.mkdtemp(prefix="dovetail-conformance-"), "db.sqlite3"),
    }
}
CACHES = {"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}}
CHANNEL_LAYERS = {
    "default": {"BACKEND": "channels.layers.InMemoryChannelLayer", "CONFIG": {"capacity": 10000}}
}
DOVETAIL = {
    "AUTHENTICATE": "conformance.hooks.authenticate",
    "AUTHORIZE": "conformance.hooks.authorize",
    "HANDLE_WRITE": "conformance.hooks.handle_write",
    "CHANNEL_LAYER": "default",
}

# The relay mode (conformance/relay_server.py): a relay holds the connections, so the project
# has no channel layer.
if os.environ.get("DOVETAIL_RELAY_URL"):
    del DOVETAIL["CHANNEL_LAYER"]
    DOVETAIL["RELAY"] = {"URL": os.environ["DOVETAIL_RELAY_URL"], "SECRET": "conformance"}
