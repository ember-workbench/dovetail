"""More than one process: the broadcasts through the channel layer of Django Channels."""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import logging
import weakref
from collections.abc import Awaitable, Callable
from typing import Any

from django.core.exceptions import ImproperlyConfigured
from dovetail_sync import protocol

logger = logging.getLogger("dovetail_django")

Handler = Callable[[dict[str, Any]], None]

#: The group of the SSE frames (``POST /sse``).
SSE_GROUP = "dovetail.sse"


def group_of(room: str) -> str:
    """The group of a room. A group name takes only ASCII letters, digits, ``-``, ``_`` and ``.``."""
    return f"dovetail.{hashlib.sha256(room.encode('utf-8', 'surrogatepass')).hexdigest()[:48]}"


class LayerLink:
    """The one channel of this process on a channel layer.

    The process listens to one channel. It adds the channel to the group of each room that has a
    member in this process, and it gives each message to the handlers of its group.
    """

    #: A channel layer forgets the members of a group after ``group_expiry`` (one day by
    #: default). The link adds its channel again each ``refresh`` seconds.
    def __init__(self, alias: str = "default", refresh: float = 600) -> None:
        self.alias = alias
        self._refresh = refresh
        self._handlers: dict[str, list[Handler]] = {}
        # A lock goes away when no call uses it.
        self._locks: weakref.WeakValueDictionary[str, asyncio.Lock] = weakref.WeakValueDictionary()
        self._channel: str | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._tasks: list[asyncio.Task[None]] = []

    @property
    def layer(self) -> Any:
        try:
            from channels.layers import get_channel_layer
        except ImportError as error:
            raise ImproperlyConfigured(
                "DOVETAIL['CHANNEL_LAYER'] needs Django Channels: pip install 'dovetail-django[channels]'."
            ) from error
        layer = get_channel_layer(self.alias)
        if layer is None:
            raise ImproperlyConfigured(f"settings.CHANNEL_LAYERS has no layer '{self.alias}'.")
        return layer

    @property
    def capacity(self) -> int:
        """The messages that the layer keeps for the channel of a process."""
        return self.layer.get_capacity("dovetail.x!x")

    @property
    def groups(self) -> int:
        """The groups that this process listens to."""
        return len(self._handlers)

    async def subscribe(self, group: str, handler: Handler) -> None:
        """Gives each message of the group to the handler. It returns when the group is live."""
        channel = await self._start()
        async with self._lock_of(group):
            handlers = self._handlers.setdefault(group, [])
            # Before the group is live, so the handler gets the first message too.
            handlers.append(handler)
            if len(handlers) > 1:
                return
            try:
                await self.layer.group_add(group, channel)
            except BaseException:
                self._handlers.pop(group, None)
                raise

    async def unsubscribe(self, group: str, handler: Handler) -> None:
        handlers = self._handlers.get(group)
        if not handlers or handler not in handlers:
            return
        handlers.remove(handler)
        async with self._lock_of(group):
            # Another handler can come while this one waits for the lock.
            if self._handlers.get(group, True):
                return
            del self._handlers[group]
            if self._channel:
                await self.layer.group_discard(group, self._channel)

    def _lock_of(self, group: str) -> asyncio.Lock:
        """The lock of a group: the layer gets the changes of a group one at a time, in order."""
        lock = self._locks.get(group)
        if lock is None:
            lock = self._locks[group] = asyncio.Lock()
        return lock

    async def send(self, group: str, payload: dict[str, Any]) -> None:
        """Sends a message to the group, from each event loop of each process."""
        await self.layer.group_send(group, {"type": "dovetail.message", "group": group, **payload})

    def stop(self) -> None:
        for task in self._tasks:
            with contextlib.suppress(RuntimeError):
                task.cancel()
        self._tasks.clear()
        self._handlers.clear()
        self._locks = weakref.WeakValueDictionary()
        self._channel = None
        self._loop = None

    async def _start(self) -> str:
        loop = asyncio.get_running_loop()
        if self._channel and self._loop is loop:
            return self._channel
        # A new event loop (a test, or a server that started again): the old channel is dead.
        self.stop()
        self._loop = loop
        self._channel = channel = await self.layer.new_channel("dovetail")
        self._tasks = [loop.create_task(self._listen(channel)), loop.create_task(self._renew(channel))]
        return channel

    async def _listen(self, channel: str) -> None:
        while True:
            try:
                message = await self.layer.receive(channel)
            except asyncio.CancelledError:
                raise
            except Exception:
                logger.exception("dovetail: the channel layer failed. The link tries again.")
                await asyncio.sleep(1)
                continue
            for handler in list(self._handlers.get(message.get("group", ""), ())):
                try:
                    handler(message)
                except Exception:
                    logger.exception("dovetail: a handler of the channel layer failed.")

    async def _renew(self, channel: str) -> None:
        while True:
            await asyncio.sleep(self._refresh)
            for group in list(self._handlers):
                with contextlib.suppress(Exception):
                    await self.layer.group_add(group, channel)


class ChannelLayerFanout:
    """The members of a room through a channel layer: a broadcast reaches each member in each process.

    A member skips the frames of its own session (``except``).
    """

    def __init__(self, link: LayerLink) -> None:
        self._link = link
        self._handlers: dict[tuple[str, str], Handler] = {}

    async def join(self, session: Any, room: str, ready: Callable[[], Awaitable[None]]) -> None:
        """Adds the session to the group of the room, then calls ``ready`` (the ack of the join)."""
        key = (session.id, room)
        if key not in self._handlers:

            def handler(message: dict[str, Any]) -> None:
                if session.is_open and message.get("except") != session.id:
                    session.sink.send_text(message["frame"])

            # A join that fails here can come again, so the key comes after the subscription.
            await self._link.subscribe(group_of(room), handler)
            self._handlers[key] = handler
        await ready()

    async def leave(self, session: Any, room: str) -> None:
        handler = self._handlers.pop((session.id, room), None)
        if handler:
            await self._link.unsubscribe(group_of(room), handler)

    async def deliver(self, room: str, message: dict[str, Any], exclude: str | None = None) -> None:
        await self._link.send(group_of(room), {"frame": protocol.encode(message), "except": exclude})


class LayerBus:
    """The bus of the SSE endpoint on a channel layer (``dovetail_sync.asgi.Bus``).

    A ``POST /sse`` can arrive in a process that does not have the stream. Each POST goes on the
    layer, and the process of the stream takes it.
    """

    def __init__(self, link: LayerLink) -> None:
        self._link = link

    async def publish(self, message: dict[str, str]) -> None:
        await self._link.send(SSE_GROUP, {"message": message})

    async def subscribe(self, listener: Callable[[dict[str, str]], None]) -> Callable[[], None]:
        def handler(message: dict[str, Any]) -> None:
            listener(message["message"])

        await self._link.subscribe(SSE_GROUP, handler)
        loop = asyncio.get_running_loop()

        def unsubscribe() -> None:
            task = loop.create_task(self._link.unsubscribe(SSE_GROUP, handler))
            # The loop keeps only a weak reference to a task.
            _pending.add(task)
            task.add_done_callback(_pending.discard)

        return unsubscribe


_pending: set[asyncio.Task[None]] = set()
