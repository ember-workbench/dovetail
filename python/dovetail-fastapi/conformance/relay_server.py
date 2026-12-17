"""The relay of the conformance suite (packages/conformance/README.md), with a WSGI app behind it.

The WSGI app has the fixture hooks. It runs in a thread of this process, on its own port, and
it sends through the relay with ``RelayClient``, as a Django project on a WSGI server does.

The global setup of the suite starts it::

    uv run python conformance/relay_server.py <port>
"""

import json
import socketserver
import sys
import threading
import wsgiref.simple_server

import uvicorn
from dovetail_sync.relay import RelayClient

from dovetail_fastapi.relay import create_relay

SECRET = "conformance"


def authenticate(body, relay):
    return {"user": None if body["token"] == "bad" else {"id": body["token"] or "anonymous"}}


def authorize(body, relay):
    room, action = body["room"], body["action"]
    return {
        "allow": room != "conformance:forbidden"
        and not (room == "conformance:read-only" and action == "write")
    }


def write(body, relay):
    op = body["op"]
    user = body["user"]["id"] if body["user"] else "guest"
    data = op["document"]["data"] if op["op"] == "upsert" else None
    if not isinstance(data, dict):
        return {"ok": True}
    attributes = data.get("attributes") or {}
    if attributes.get("title") == "":
        error = {"status": "422", "title": "Invalid", "source": {"pointer": "/data/attributes/title"}}
        return {"ok": False, "status": 422, "errors": [error]}
    if data["type"] == "comment" and isinstance(attributes.get("notify"), str):
        relay.notify(
            attributes["notify"],
            id=f"n-{data['id']}",
            verb="commented",
            actor={"type": "user", "id": user},
            target={"type": "comment", "id": data["id"]},
        )
        return {"ok": True}
    return {"ok": True, "document": {"data": {**data, "attributes": {**attributes, "editedBy": user}}}}


HOOKS = {"/authenticate": authenticate, "/authorize": authorize, "/write": write}


class Quiet(wsgiref.simple_server.WSGIRequestHandler):
    def log_message(self, *args):
        pass


class Threads(socketserver.ThreadingMixIn, wsgiref.simple_server.WSGIServer):
    daemon_threads = True


def main(port: int) -> None:
    relay = RelayClient(f"http://127.0.0.1:{port}", SECRET)

    def hooks(environ, start_response):
        if environ.get("HTTP_AUTHORIZATION") != f"Bearer {SECRET}":
            start_response("401 Unauthorized", [])
            return [b""]
        body = json.loads(environ["wsgi.input"].read(int(environ["CONTENT_LENGTH"])))
        start_response("200 OK", [("Content-Type", "application/json")])
        return [json.dumps(HOOKS[environ["PATH_INFO"]](body, relay)).encode()]

    upstream = wsgiref.simple_server.make_server("127.0.0.1", 0, hooks, Threads, Quiet)
    threading.Thread(target=upstream.serve_forever, daemon=True).start()
    app = create_relay(
        upstream=f"http://127.0.0.1:{upstream.server_port}", secret=SECRET, authenticate="upstream"
    )
    print(f"dovetail conformance relay (FastAPI) on {port}", file=sys.stderr)
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning")


if __name__ == "__main__":
    main(int(sys.argv[1]))
