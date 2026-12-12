"""The Channels consumer of Dovetail. Each WebSocket text frame is one frame of the protocol, so
the client uses `@dovetail-ts/transport-ws` with no change.

```python
# asgi.py
from channels.routing import ProtocolTypeRouter, URLRouter
from django.urls import path
from dovetail_django.consumer import DovetailConsumer

application = ProtocolTypeRouter({
    "http": django_asgi_app,
    "websocket": URLRouter([path("ws/dovetail/", DovetailConsumer.as_asgi())]),
})
```

A consumer handles its messages one at a time, in order, so the frames of a session run in
order. The token comes in `hello`, as on each other transport.
"""

from __future__ import annotations

from typing import Any

from channels.generic.websocket import AsyncWebsocketConsumer
from django.core.exceptions import ImproperlyConfigured
from dovetail_sync.server import Session

import dovetail_django

from .conf import alias

__all__ = ["ConsumerSink", "DovetailConsumer"]


class ConsumerSink:
    """The wire of one consumer. Its channel is the member of the groups of the rooms."""

    def __init__(self, consumer: AsyncWebsocketConsumer) -> None:
        self._consumer = consumer

    @property
    def channel_name(self) -> str:
        return str(self._consumer.channel_name)

    async def send_text(self, text: str) -> None:
        await self._consumer.send(text_data=text)

    async def close(self, code: int, reason: str) -> None:
        await self._consumer.close(code=code, reason=reason)


class DovetailConsumer(AsyncWebsocketConsumer):
    """Serves the protocol on a WebSocket, with the server of the process."""

    session: Session | None = None

    @property
    def channel_layer_alias(self) -> str:
        return alias("CHANNEL_LAYER")

    async def connect(self) -> None:
        if self.channel_layer is None:
            raise ImproperlyConfigured(
                f"Dovetail needs a channel layer: set CHANNEL_LAYERS[{self.channel_layer_alias!r}]."
            )
        await self.accept()
        dovetail_django.start_sweeps()
        self.session = dovetail_django.server().connect(ConsumerSink(self))

    async def receive(self, text_data: str | None = None, bytes_data: bytes | None = None) -> None:
        if self.session is not None:
            # A binary frame is not JSON text, so it gets an `invalid-message` error.
            await self.session.receive(text_data if text_data is not None else "")

    async def disconnect(self, code: int) -> None:
        if self.session is not None:
            await self.session.closed()

    async def dovetail_relay(self, event: dict[str, Any]) -> None:
        """A relay of a room from the channel layer (`ChannelLayerFanout`)."""
        receive = getattr(dovetail_django.get_fanout(), "receive", None)
        if receive is not None:
            await receive(self.channel_name, event)
