from __future__ import annotations

import os
from collections.abc import Iterator

import pytest
from channels.layers import channel_layers
from django.core.cache import caches

import dovetail_django


@pytest.fixture(autouse=True)
def fresh() -> Iterator[None]:
    """Each test gets a new server, a new channel layer and an empty cache."""
    dovetail_django.reset()
    channel_layers.backends = {}
    caches["default"].clear()
    yield
    dovetail_django.reset()
    channel_layers.backends = {}

# The Redis test needs a Redis server. CI has none, so the test runs only when the URL is set.
collect_ignore = [] if os.environ.get("DOVETAIL_REDIS_URL") else ["test_redis.py"]
