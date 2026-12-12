"""The setting DOVETAIL and the server of the app."""

from __future__ import annotations

import threading
from typing import Any

import pytest
from django.core.exceptions import ImproperlyConfigured
from django.test import override_settings
from dovetail_sync.server import Server

import dovetail_django
from dovetail_django.conf import server_options
from dovetail_django.fanout import ChannelLayerFanout
from dovetail_django.feed_log import CacheFeedLog
from dovetail_django.stores import ModelDocPersistence, ModelNotificationStore
from tests import hooks

REDIS = {"default": {"BACKEND": "django.core.cache.backends.redis.RedisCache", "LOCATION": "redis://127.0.0.1:1"}}


def quiet(message: str) -> None:
    return None


def test_loads_each_dotted_path_and_keeps_each_object() -> None:
    limits = {"max_rooms": 3}
    with override_settings(
        DOVETAIL={
            "AUTHENTICATE": "tests.hooks.authenticate",
            "AUTHORIZE": hooks.authorize,
            "LIMITS": limits,
            "ALLOW_ANONYMOUS": True,
            "AWARENESS_TIMEOUT": 12,
            "ON_WARNING": quiet,
        }
    ):
        options = server_options()
    assert options["authenticate"] is hooks.authenticate
    assert options["authorize"] is hooks.authorize
    assert options["limits"] is limits
    assert options["allow_anonymous"] is True
    assert options["awareness_timeout"] == 12


def test_gives_the_stores_of_django_by_default() -> None:
    with override_settings(DOVETAIL={"ON_WARNING": quiet}):
        options = server_options()
    assert isinstance(options["fanout"], ChannelLayerFanout)
    assert options["fanout"].alias == "default"
    assert isinstance(options["feed_log"], CacheFeedLog)
    assert isinstance(options["notifications"], ModelNotificationStore)
    assert isinstance(options["docs"], ModelDocPersistence)
    assert callable(options["run_sync"])


def test_names_another_channel_layer_and_another_cache() -> None:
    with override_settings(DOVETAIL={"CHANNEL_LAYER": "fast", "CACHE": "feed", "ON_WARNING": quiet}):
        options = server_options()
    assert options["fanout"].alias == "fast"
    assert options["feed_log"]._cache_value == "feed"


def test_refuses_a_key_that_it_does_not_know() -> None:
    with override_settings(DOVETAIL={"AUTHORISE": "tests.hooks.authorize"}):
        with pytest.raises(ImproperlyConfigured, match="AUTHORISE"):
            server_options()


def test_warns_when_the_cache_of_the_feed_has_no_atomic_incr() -> None:
    warnings: list[str] = []
    with override_settings(DOVETAIL={"AUTHORIZE": hooks.authorize, "ON_WARNING": warnings.append}):
        dovetail_django.server()
    assert len(warnings) == 1
    assert "LocMemCache" in warnings[0] and "Redis or Memcached" in warnings[0]
    dovetail_django.reset()
    warnings.clear()
    with override_settings(CACHES=REDIS, DOVETAIL={"AUTHORIZE": hooks.authorize, "ON_WARNING": warnings.append}):
        dovetail_django.server()
    assert warnings == []


def test_makes_one_server_and_a_new_one_when_the_setting_changes() -> None:
    first = dovetail_django.server()
    assert isinstance(first, Server)
    assert dovetail_django.server() is first
    with override_settings(DOVETAIL={"ON_WARNING": quiet}):
        second = dovetail_django.server()
        assert second is not first
    assert dovetail_django.server() is not second


async def test_runs_a_plain_hook_through_sync_to_async() -> None:
    threads: list[Any] = []

    def hook(token: str) -> dict[str, str]:
        threads.append(threading.current_thread())
        return {"id": token}

    with override_settings(DOVETAIL={"AUTHENTICATE": hook, "AUTHORIZE": hooks.authorize, "ON_WARNING": quiet}):
        user = await dovetail_django.server().authenticate("u1")
    assert user == {"id": "u1"}
    assert threads and threads[0] is not threading.main_thread()
