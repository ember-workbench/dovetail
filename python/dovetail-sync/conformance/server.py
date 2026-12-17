"""The server of the conformance suite (packages/conformance/README.md), with the fixture hooks.

The global setup of the suite starts it::

    uv run python conformance/server.py <port>
"""

import sys

import uvicorn

from dovetail_sync.asgi import DovetailASGI
from dovetail_sync.server import Server, user_id_of


def authorize(user, room, action):
    return room != "conformance:forbidden" and not (room == "conformance:read-only" and action == "write")


async def handle_write(write):
    op = write["op"]
    user = user_id_of(write["user"]) if write["user"] else "guest"
    data = op["document"]["data"] if op["op"] == "upsert" else None
    if not isinstance(data, dict):
        return {"ok": True}
    attributes = data.get("attributes") or {}
    if attributes.get("title") == "":
        error = {"status": "422", "title": "Invalid", "source": {"pointer": "/data/attributes/title"}}
        return {"ok": False, "status": 422, "errors": [error]}
    if data["type"] == "comment" and isinstance(attributes.get("notify"), str):
        await server.notify(
            attributes["notify"],
            id=f"n-{data['id']}",
            verb="commented",
            actor={"type": "user", "id": user},
            target={"type": "comment", "id": data["id"]},
        )
        return {"ok": True}
    return {"ok": True, "document": {"data": {**data, "attributes": {**attributes, "editedBy": user}}}}


server = Server(
    authenticate=lambda token: None if token == "bad" else {"id": token or "anonymous"},
    authorize=authorize,
    handle_write=handle_write,
)
app = DovetailASGI(server, path="/dovetail")

if __name__ == "__main__":
    print(f"dovetail conformance server on {sys.argv[1]}", file=sys.stderr)
    uvicorn.run(app, host="127.0.0.1", port=int(sys.argv[1]), log_level="warning")
