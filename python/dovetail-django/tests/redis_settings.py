"""The settings of the Redis test (tests/test_redis.py): the Redis cache and channels_redis.

The test runs only when DOVETAIL_REDIS_URL is set (CI has no Redis). Each run uses its own key
prefix (DOVETAIL_REDIS_PREFIX), so it never deletes the keys of another program.
"""

import os

from tests import settings as _tests

# The settings of the tests, with Redis on top.
globals().update({name: value for name, value in vars(_tests).items() if name.isupper()})

_URL = os.environ["DOVETAIL_REDIS_URL"]
_PREFIX = os.environ.get("DOVETAIL_REDIS_PREFIX", "dovetail-test")
CACHES = {
    "default": {"BACKEND": "django.core.cache.backends.redis.RedisCache", "LOCATION": _URL, "KEY_PREFIX": _PREFIX}
}
CHANNEL_LAYERS = {
    "default": {
        "BACKEND": "channels_redis.core.RedisChannelLayer",
        "CONFIG": {"hosts": [_URL], "prefix": _PREFIX, "capacity": 1000},
    }
}
