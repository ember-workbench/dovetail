"""The fixture hooks of the conformance contract."""

import dovetail_django


def authenticate(token):
    return None if token == "bad" else {"id": token or "anonymous"}


def authorize(user, room, action):
    # A sync hook: it runs in a thread.
    return room != "conformance:forbidden" and not (room == "conformance:read-only" and action == "write")


async def handle_write(write):
    op = write["op"]
    user = write["user"]["id"] if write["user"] else "guest"
    data = op["document"]["data"] if op["op"] == "upsert" else None
    if not isinstance(data, dict):
        return {"ok": True}
    attributes = data.get("attributes") or {}
    if attributes.get("title") == "":
        error = {"status": "422", "title": "Invalid", "source": {"pointer": "/data/attributes/title"}}
        return {"ok": False, "status": 422, "errors": [error]}
    if data["type"] == "comment" and isinstance(attributes.get("notify"), str):
        await dovetail_django.anotify(
            attributes["notify"],
            id=f"n-{data['id']}",
            verb="commented",
            actor={"type": "user", "id": user},
            target={"type": "comment", "id": data["id"]},
        )
        return {"ok": True}
    return {"ok": True, "document": {"data": {**data, "attributes": {**attributes, "editedBy": user}}}}
