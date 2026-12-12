"""The ASGI app of the conformance suite: the consumer at `ws/dovetail/`, and Socket.IO at
`socket.io/` around it."""

import os

from channels.routing import ProtocolTypeRouter, URLRouter
from django.core.asgi import get_asgi_application
from django.urls import path

from dovetail_django.consumer import DovetailConsumer
from dovetail_django.socketio import application as with_socketio

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "conformance.settings")
http = get_asgi_application()

application = with_socketio(
    ProtocolTypeRouter(
        {
            "http": http,
            "websocket": URLRouter([path("ws/dovetail/", DovetailConsumer.as_asgi())]),
        }
    )
)
