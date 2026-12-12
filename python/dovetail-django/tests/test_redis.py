"""Two processes on Redis: channels_redis carries the relays, and the Redis cache gives the
cursors. conftest.py collects this file only when DOVETAIL_REDIS_URL is set."""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
import uuid
from pathlib import Path
from typing import Any

from channels_redis.core import RedisChannelLayer

from dovetail_django.fanout import ChannelLayerFanout

ROOT = Path(__file__).resolve().parent.parent

# A second process: it publishes to a room through the server of the app, on Redis.
PUBLISH = """
import asyncio, os, sys
import django
django.setup()
import dovetail_django

async def main():
    for n in range(int(sys.argv[1])):
        await dovetail_django.apublish("note:r", {"data": {"type": "note", "id": str(n)}})
    print(dovetail_django.server()._feed_log.cursor("note:r"))

asyncio.run(main())
"""

# A process that appends ops to the feed of one room through the Redis cache.
APPEND = """
import django
django.setup()
from dovetail_django.feed_log import CacheFeedLog
log = CacheFeedLog()
print(",".join(log.append("note:r", [{"n": n}]) for n in range(50)))
"""


def run(script: str, *args: str, prefix: str) -> subprocess.Popen[str]:
    env = {
        **os.environ,
        "DJANGO_SETTINGS_MODULE": "tests.redis_settings",
        "DOVETAIL_REDIS_PREFIX": prefix,
        "PYTHONPATH": str(ROOT),
    }
    return subprocess.Popen(
        [sys.executable, "-c", script, *args], cwd=ROOT, env=env, stdout=subprocess.PIPE, text=True
    )


class Session:
    def __init__(self, channel: str) -> None:
        self.id = "s-redis"
        self.sink = type("Sink", (), {"channel_name": channel})()
        self.rooms = {"note:r"}
        self.sent: list[dict[str, Any]] = []
        self.closes: list[tuple[int, str]] = []

    def send_message(self, message: dict[str, Any]) -> None:
        self.sent.append(message)

    async def close(self, code: int, reason: str) -> None:
        self.closes.append((code, reason))


async def test_a_member_gets_each_relay_of_another_process_in_order() -> None:
    prefix = f"dovetail-test-{uuid.uuid4().hex[:8]}"
    layer = RedisChannelLayer(hosts=[os.environ["DOVETAIL_REDIS_URL"]], prefix=prefix, capacity=1000)
    fanout = ChannelLayerFanout(layer=layer)
    session = Session(await layer.new_channel())

    async def ready() -> None:
        return None

    await fanout.join(session, "note:r", ready)
    count = 200
    sender = run(PUBLISH, str(count), prefix=prefix)
    while len(session.sent) < count:
        event = await asyncio.wait_for(layer.receive(session.sink.channel_name), 20)
        await fanout.receive(session.sink.channel_name, event)
    last, _ = sender.communicate(timeout=20)
    assert sender.returncode == 0
    assert [m["ops"][0]["document"]["data"]["id"] for m in session.sent] == [str(n) for n in range(count)]
    cursors = [int(m["cursor"][1:]) for m in session.sent]
    assert cursors == list(range(cursors[0], cursors[0] + count))
    assert session.sent[-1]["cursor"] == last.strip()
    assert session.closes == []
    await fanout.leave(session, "note:r")
    await layer.close_pools()


def test_two_processes_append_to_one_feed_with_distinct_cursors() -> None:
    prefix = f"dovetail-test-{uuid.uuid4().hex[:8]}"
    writers = [run(APPEND, prefix=prefix) for _ in range(2)]
    outputs = [writer.communicate(timeout=30)[0] for writer in writers]
    assert [writer.returncode for writer in writers] == [0, 0]
    cursors = [int(cursor[1:]) for output in outputs for cursor in output.strip().split(",")]
    assert len(set(cursors)) == 100
    assert max(cursors) - min(cursors) == 99
    reader = run(
        "import django\ndjango.setup()\nimport json\nfrom dovetail_django.feed_log import CacheFeedLog\n"
        f"print(json.dumps(CacheFeedLog().since('note:r', {min(cursors) - 1})))",
        prefix=prefix,
    )
    entries = json.loads(reader.communicate(timeout=30)[0])
    assert [entry[0] for entry in entries] == sorted(cursors)
