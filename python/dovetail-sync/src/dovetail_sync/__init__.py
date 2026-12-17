"""Dovetail for Python: real-time and offline sync. See https://ember-workbench.dev/dovetail/."""

from . import protocol

#: The newest version of the wire protocol (docs/protocol.md) that this package speaks.
PROTOCOL_VERSION = 1

__version__ = "2.0.1"

__all__ = ["PROTOCOL_VERSION", "__version__", "protocol"]
