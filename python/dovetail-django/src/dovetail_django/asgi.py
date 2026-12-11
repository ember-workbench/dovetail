"""The ASGI app of Dovetail for a Django project.

::

    # asgi.py
    from django.core.asgi import get_asgi_application
    from dovetail_django.asgi import application

    application = application(get_asgi_application())

It serves ``/dovetail/ws``, ``/dovetail/sse``, ``/dovetail/socket.io``,
``/dovetail/notifications`` and ``/dovetail/locks``, and ``/dovetail/support`` with the
``DOVETAIL["SUPPORT"]`` entry. Each other path goes to the app that you
give, as the Django app or the router of Django Channels.
"""

from __future__ import annotations

from typing import Any

from . import state


def application(fallback: Any = None) -> Any:
    """The ASGI app of this process. ``fallback`` is the ASGI app for each other path."""
    return state.application(fallback)
