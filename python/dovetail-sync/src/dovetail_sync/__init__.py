"""Real-time and offline sync. See https://ember-workbench.dev/dovetail/."""

from __future__ import annotations

from . import protocol
from .protocol import encode, parse
from .server import (
    DEFAULT_SERVER_LIMITS,
    Fanout,
    LocalFanout,
    NotificationsApp,
    Refusal,
    Server,
    Session,
    Sink,
    handle_notifications,
)
from .stores import MemoryDocPersistence, MemoryFeedLog, MemoryNotificationStore, TooLarge

__version__ = "1.0.0"

# The newest version of the wire protocol (docs/protocol.md) that this package speaks.
PROTOCOL_VERSION = 1

__all__ = [
    "DEFAULT_SERVER_LIMITS",
    "PROTOCOL_VERSION",
    "Fanout",
    "LocalFanout",
    "MemoryDocPersistence",
    "MemoryFeedLog",
    "MemoryNotificationStore",
    "NotificationsApp",
    "Refusal",
    "Server",
    "Session",
    "Sink",
    "TooLarge",
    "__version__",
    "encode",
    "handle_notifications",
    "parse",
    "protocol",
]
