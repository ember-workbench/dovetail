"""Hooks that the settings of the tests name by their dotted paths."""

import threading

from tests.app.models import User

calls = []


def authenticate(token):
    # A sync hook can use the ORM: it runs in a thread.
    calls.append(("authenticate", threading.current_thread() is threading.main_thread()))
    return User.objects.filter(name=token).first()


async def authorize(user, room, action):
    return room != "forbidden"


def handle_write(write):
    return {"ok": True}
