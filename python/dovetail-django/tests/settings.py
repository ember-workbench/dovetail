"""The Django project of the tests: SQLite, the memory cache and the memory channel layer."""

SECRET_KEY = "tests-only"
DEBUG = False
ALLOWED_HOSTS = ["testserver", "127.0.0.1", "localhost"]
INSTALLED_APPS = ["django.contrib.contenttypes", "dovetail_django", "tests.app"]
ROOT_URLCONF = "tests.urls"
DATABASES = {"default": {"ENGINE": "django.db.backends.sqlite3", "NAME": ":memory:"}}
CACHES = {"default": {"BACKEND": "django.core.cache.backends.locmem.LocMemCache"}}
CHANNEL_LAYERS = {"default": {"BACKEND": "channels.layers.InMemoryChannelLayer"}}
USE_TZ = True
DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"
DOVETAIL = {
    "AUTHENTICATE": "tests.hooks.authenticate",
    "AUTHORIZE": "tests.hooks.authorize",
    "HANDLE_WRITE": "tests.hooks.handle_write",
    "ON_WARNING": "tests.settings.quiet",
}


def quiet(message: str) -> None:
    """The tests check the warnings where they matter."""
