"""The settings of the conformance project in the relay mode: the same hooks, on a WSGI server.

A relay of ``dovetail-fastapi`` holds the connections (conformance/relay_server.py).
"""

import os

from .settings import *  # noqa: F403
from .settings import DOVETAIL as HOOKS

ROOT_URLCONF = "conformance.relay_urls"
DOVETAIL = {
    "AUTHENTICATE": HOOKS["AUTHENTICATE"],
    "AUTHORIZE": HOOKS["AUTHORIZE"],
    "HANDLE_WRITE": HOOKS["HANDLE_WRITE"],
    "RELAY": {"URL": os.environ["DOVETAIL_RELAY_URL"], "SECRET": "conformance"},
}
