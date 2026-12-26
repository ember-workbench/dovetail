import asyncio
import json
import os

import django
import pytest
from django.core.cache import caches
from django.core.management import call_command
from django.test.utils import override_settings

import dovetail_django


def pytest_configure():
    os.environ.setdefault("DJANGO_SETTINGS_MODULE", "tests.settings")
    django.setup()


@pytest.fixture(scope="session", autouse=True)
def database():
    call_command("migrate", run_syncdb=True, verbosity=0)


@pytest.fixture(autouse=True)
def clean():
    from channels.layers import channel_layers

    from dovetail_django.models import AuditEvent, Notification
    from tests.app import hooks
    from tests.app.models import Comment, Draft, Invoice, Note, User

    yield
    dovetail_django.reset()
    for model in (Comment, Note, Invoice, Draft, User, Notification, AuditEvent):
        model.objects.all().delete()
    caches["default"].clear()
    channel_layers.backends.clear()
    hooks.calls.clear()


@pytest.fixture
def configure():
    """Sets ``settings.DOVETAIL`` for one test."""
    overrides = []

    def apply(**options):
        dovetail_django.reset()
        override = override_settings(DOVETAIL=options)
        override.enable()
        overrides.append(override)

    yield apply
    for override in reversed(overrides):
        override.disable()


class Wire:
    """A wire in memory: it keeps each frame that the server sends."""

    def __init__(self):
        self.frames = []
        self.closed = None

    def send_text(self, text):
        self.frames.append(json.loads(text))

    def close(self, code, reason):
        self.closed = (code, reason)

    async def next(self):
        """The next frame. It waits, because a channel layer delivers later."""
        for _ in range(200):
            if self.frames:
                return self.frames.pop(0)
            await asyncio.sleep(0.005)
        raise AssertionError("no frame")


async def send(session, message):
    await session.receive(json.dumps(message))


async def connect(server, token="guest", room=None):
    """Gives ``(session, wire)`` after the hello, and after the join of ``room``."""
    wire = Wire()
    session = server.connect(wire)
    hello = {"type": "hello", "versions": [1]}
    if token is not None:
        hello["token"] = token
    await send(session, hello)
    assert (await wire.next())["type"] == "welcome"
    if room:
        await send(session, {"type": "join", "id": "j", "room": room})
        assert (await wire.next())["type"] == "ack"
    return session, wire
