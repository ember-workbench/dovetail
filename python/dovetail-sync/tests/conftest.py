import json

import pytest

from dovetail_sync.server import Server
from dovetail_sync.stores import MemoryFeedLog


class Wire:
    """A wire in memory: it keeps each frame that the server sends."""

    def __init__(self):
        self.frames = []
        self.closed = None

    def send_text(self, text):
        self.frames.append(json.loads(text))

    def close(self, code, reason):
        self.closed = (code, reason)

    def next(self):
        return self.frames.pop(0)


async def send(session, message):
    await session.receive(json.dumps(message))


async def connect(server, token="guest", room=None):
    """Gives ``(session, wire, welcome)`` after the hello, and after the join of ``room``."""
    wire = Wire()
    session = server.connect(wire)
    hello = {"type": "hello", "versions": [1]}
    if token is not None:
        hello["token"] = token
    await send(session, hello)
    welcome = wire.next()
    if room:
        await send(session, {"type": "join", "id": "j", "room": room})
        wire.next()
    return session, wire, welcome


def note(title):
    return {"op": "upsert", "document": {"data": {"type": "note", "id": "1", "attributes": {"title": title}}}}


def zero_log(**options):
    """The time 0, so the cursors of a new room start at c1."""
    return MemoryFeedLog(clock=lambda: 0, **options)


@pytest.fixture
def server():
    return Server(
        authenticate=lambda token: None if token == "bad" else {"id": token or "anonymous"},
        feed_log=zero_log(),
        on_warning=lambda message: None,
    )
