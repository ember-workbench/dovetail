"""The fanout of a Django app: the members of a room get its relays through the channel layer.

A session of the consumer or of Socket.IO has a channel. A join adds the channel to the group of
the room, and a relay goes to the group. Thus the members get each relay on both transports, in
each process (ADR 0032).

A channel layer can lose a message (a full channel) and can change the order of two messages
(`channels_redis` sorts them by the clock of the sender). So each relay has a sequence number in
its stream: the relays of one room from one process. A session keeps a relay that comes early,
until the relays before it come. When a missing relay does not come in `wait` seconds, or more
than `max_waiting` relays wait, the session closes with 1013. The client connects again and
joins with `since`.
"""

from __future__ import annotations

import asyncio
import hashlib
import threading
import time
import uuid
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any, Protocol

from channels.layers import BaseChannelLayer, get_channel_layer

__all__ = ["RELAY", "ChannelLayerFanout", "group_name"]

# The type of a relay message on the channel layer. The consumer handles it in `dovetail_relay`.
RELAY = "dovetail.relay"

# The name of this process in the stream names.
PROCESS = uuid.uuid4().hex[:12]

# The streams that a session keeps for one room. A stream with no relay that waits goes first.
MAX_STREAMS = 64


def group_name(room: str) -> str:
    """The group of a room: `dovetail.` and 40 hex characters of the SHA-256 of the room.

    A group name of Channels has only ASCII letters, digits, `-`, `_` and `.`, and fewer than 100
    characters. A room can have any character.
    """
    return "dovetail." + hashlib.sha256(room.encode("utf-8", "surrogatepass")).hexdigest()[:40]


class _Sink(Protocol):
    channel_name: str


class _Session(Protocol):
    """The parts of a session of `dovetail_sync` that the fanout uses."""

    id: str
    rooms: set[str]

    @property
    def sink(self) -> _Sink: ...

    def send_message(self, message: dict[str, Any]) -> None: ...

    async def close(self, code: int, reason: str) -> None: ...


@dataclass
class _Stream:
    expected: int | None = None
    waiting: dict[int, dict[str, Any]] = field(default_factory=dict)
    timer: asyncio.TimerHandle | None = None


@dataclass
class _Member:
    session: _Session
    rooms: dict[str, OrderedDict[str, _Stream]] = field(default_factory=dict)
    waiting: int = 0
    dead: bool = False


class ChannelLayerFanout:
    """The fanout of the server of a Django app, for the consumer and for Socket.IO.

    `alias` names the channel layer of the setting `CHANNEL_LAYERS`. `max_rooms` limits the
    streams that this process keeps as a sender: it forgets the oldest room, and a later relay of
    that room starts a new stream. `sweep()` adds each membership again, because a channel layer
    ends a membership after `group_expiry` (one day by default). `refresh_every` is the least
    number of seconds between two of these adds. The default 0 adds them at each sweep (ADR 0032).
    """

    def __init__(
        self,
        alias: str = "default",
        *,
        layer: BaseChannelLayer | None = None,
        wait: float = 2.0,
        max_waiting: int = 256,
        max_rooms: int = 10_000,
        refresh_every: float = 0.0,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.alias = alias
        self._layer = layer
        self.wait = wait
        self.max_waiting = max_waiting
        self.max_rooms = max_rooms
        self.refresh_every = refresh_every
        self._clock = clock
        self._refreshed = clock()
        self._streams: OrderedDict[str, tuple[str, int]] = OrderedDict()
        self._made = 0
        self._lock = threading.Lock()
        self._members: dict[str, _Member] = {}

    @property
    def layer(self) -> BaseChannelLayer:
        layer = self._layer if self._layer is not None else get_channel_layer(self.alias)
        if layer is None:
            raise RuntimeError(f"Dovetail: the setting CHANNEL_LAYERS has no layer {self.alias!r}")
        return layer

    async def join(self, session: _Session, room: str, ready: Callable[[], Awaitable[None]]) -> None:
        """Adds the channel of the session to the group of the room, then calls `ready`.

        Thus the ack of the join goes before each relay that the member gets.
        """
        channel = session.sink.channel_name
        await self.layer.group_add(group_name(room), channel)
        member = self._members.setdefault(channel, _Member(session))
        member.rooms[room] = OrderedDict()
        await ready()

    async def leave(self, session: _Session, room: str) -> None:
        channel = session.sink.channel_name
        member = self._members.get(channel)
        if member is not None:
            for stream in member.rooms.pop(room, OrderedDict()).values():
                self._forget(member, stream)
            if not member.rooms:
                del self._members[channel]
        await self.layer.group_discard(group_name(room), channel)

    async def deliver(self, room: str, message: dict[str, Any], except_: str | None = None) -> None:
        """Sends the message to each member of the room, but not to the session `except_`."""
        stream, seq = self._next(room)
        event = {"type": RELAY, "room": room, "stream": stream, "seq": seq, "except": except_, "message": message}
        await self.layer.group_send(group_name(room), event)

    async def receive(self, channel: str, event: dict[str, Any]) -> None:
        """Gives a relay of the channel layer to the session of the channel, in order."""
        member = self._members.get(channel)
        room = event.get("room")
        if member is None or member.dead or not isinstance(room, str) or room not in member.rooms:
            return
        streams = member.rooms[room]
        name = str(event.get("stream"))
        stream = streams.get(name)
        if stream is None:
            stream = streams[name] = _Stream()
            self._trim(member, streams)
        streams.move_to_end(name)
        seq = event.get("seq")
        if not isinstance(seq, int):
            return
        if stream.expected is None:
            # The first relay of a stream after the join sets its start.
            stream.expected = seq
        if seq < stream.expected:
            # It was sent after the join, and came after a later relay of the first ones.
            self._send(member, event)
            return
        if seq > stream.expected:
            stream.waiting[seq] = event
            member.waiting += 1
            if member.waiting > self.max_waiting:
                await self._end(member, "too many relays out of order")
            elif stream.timer is None:
                loop = asyncio.get_running_loop()
                stream.timer = loop.call_later(self.wait, self._lost, member)
            return
        self._send(member, event)
        stream.expected += 1
        while stream.expected in stream.waiting:
            self._send(member, stream.waiting.pop(stream.expected))
            member.waiting -= 1
            stream.expected += 1
        if not stream.waiting and stream.timer is not None:
            stream.timer.cancel()
            stream.timer = None

    async def sweep(self) -> None:
        """Adds each membership of this process again, when `refresh_every` has passed."""
        if self._clock() - self._refreshed < self.refresh_every:
            return
        self._refreshed = self._clock()
        for channel, member in list(self._members.items()):
            for room in list(member.rooms):
                await self.layer.group_add(group_name(room), channel)

    def members(self) -> int:
        """The sessions of this process that are in a room."""
        return len(self._members)

    def _next(self, room: str) -> tuple[str, int]:
        with self._lock:
            entry = self._streams.pop(room, None)
            if entry is None:
                self._made += 1
                entry = (f"{PROCESS}.{self._made}", 0)
            made = (entry[0], entry[1] + 1)
            self._streams[room] = made
            if len(self._streams) > self.max_rooms:
                self._streams.popitem(last=False)
            return made

    def _send(self, member: _Member, event: dict[str, Any]) -> None:
        if event.get("except") != member.session.id:
            member.session.send_message(event["message"])

    def _trim(self, member: _Member, streams: OrderedDict[str, _Stream]) -> None:
        while len(streams) > MAX_STREAMS:
            idle = next((name for name, stream in streams.items() if not stream.waiting), None)
            if idle is None:
                return
            self._forget(member, streams.pop(idle))

    def _forget(self, member: _Member, stream: _Stream) -> None:
        member.waiting -= len(stream.waiting)
        stream.waiting.clear()
        if stream.timer is not None:
            stream.timer.cancel()
            stream.timer = None

    def _lost(self, member: _Member) -> None:
        task = asyncio.ensure_future(self._end(member, "a relay was lost"))
        _TASKS.add(task)
        task.add_done_callback(_TASKS.discard)

    async def _end(self, member: _Member, reason: str) -> None:
        if member.dead:
            return
        member.dead = True
        for streams in member.rooms.values():
            for stream in streams.values():
                self._forget(member, stream)
        await member.session.close(1013, reason)


# The close tasks of the timers, so that the loop does not lose them.
_TASKS: set[asyncio.Future[None]] = set()
