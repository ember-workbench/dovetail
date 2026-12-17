import asyncio
import json
import threading

from django.core.asgi import get_asgi_application

import dovetail_django
from dovetail_django.asgi import application

HELLO = json.dumps({"type": "hello", "versions": [1]})


class Client:
    def __init__(self, app, scope):
        self.incoming = asyncio.Queue()
        self.outgoing = asyncio.Queue()
        self.task = asyncio.ensure_future(app(scope, self.incoming.get, self.outgoing.put))

    def give(self, event):
        self.incoming.put_nowait(event)

    async def next(self):
        return await asyncio.wait_for(self.outgoing.get(), 2)


def http(method, path, query=b""):
    return {
        "type": "http",
        "method": method,
        "path": path,
        "raw_path": path.encode(),
        "headers": [],
        "query_string": query,
        "scheme": "http",
        "server": ("testserver", 80),
        "client": ("127.0.0.1", 1),
        "http_version": "1.1",
        "asgi": {"version": "3.0"},
    }


async def request(app, method, path, query=b""):
    client = Client(app, http(method, path, query))
    client.give({"type": "http.request", "body": b"", "more_body": False})
    start = await client.next()
    return start["status"], (await client.next())["body"]


async def member(app, room):
    client = Client(app, {"type": "websocket", "path": "/dovetail/ws", "headers": []})
    client.give({"type": "websocket.connect"})
    await client.next()
    client.give({"type": "websocket.receive", "text": HELLO})
    await client.next()
    client.give({"type": "websocket.receive", "text": json.dumps({"type": "join", "id": "j", "room": room})})
    await client.next()
    return client


class TestApplication:
    async def test_serves_dovetail_under_the_path_and_django_for_each_other_path(self):
        app = application(get_asgi_application())
        assert (await request(app, "GET", "/dovetail/notifications"))[0] == 401
        assert (await request(app, "GET", "/dovetail/socket.io/", b"EIO=4&transport=polling"))[0] == 200
        client = await member(app, "n")
        status, body = await request(app, "GET", "/publish", b"id=7")
        assert status == 200
        feed = json.loads((await client.next())["text"])
        assert feed["cursor"] == body.decode()
        assert feed["ops"][0]["document"]["data"]["id"] == "7"
        app.hub.stop()

    async def test_takes_the_path_and_the_socket_io_switch_of_the_settings(self, configure):
        configure(PATH="/live/", SOCKETIO=False)
        app = application()
        assert (await request(app, "GET", "/live/notifications"))[0] == 401
        assert (await request(app, "GET", "/dovetail/notifications"))[0] == 404
        assert (await request(app, "GET", "/live/socket.io/", b"EIO=4&transport=polling"))[0] == 404
        app.hub.stop()

    async def test_is_one_app_for_the_process(self):
        app = application()
        assert application() is app
        assert app.server is dovetail_django.server()
        app.hub.stop()

    async def test_publishes_from_a_plain_thread_to_the_members_of_this_process(self):
        app = application()
        client = await member(app, "n")
        done = []

        def work():
            done.append(dovetail_django.publish("n", {"data": {"type": "note", "id": "1"}}))

        thread = threading.Thread(target=work)
        thread.start()
        feed = json.loads((await client.next())["text"])
        thread.join()
        assert feed["cursor"] == done[0]
        app.hub.stop()

    async def test_carries_the_sse_frames_on_the_channel_layer(self, configure):
        configure(CHANNEL_LAYER="default")
        app = application()
        scope = {**http("GET", "/dovetail/sse")}
        stream = Client(app, scope)
        assert (await stream.next())["status"] == 200
        opened = (await stream.next())["body"].decode()
        connection = json.loads(opened.split("data: ")[1])["connection"]
        post = Client(
            app, {**http("POST", "/dovetail/sse"), "headers": [(b"dovetail-connection", connection.encode())]}
        )
        post.give({"type": "http.request", "body": HELLO.encode(), "more_body": False})
        assert (await post.next())["status"] == 202
        welcome = json.loads((await stream.next())["body"].decode()[6:])
        assert welcome["type"] == "welcome"
        stream.give({"type": "http.disconnect"})
        await asyncio.wait_for(stream.task, 2)
        app.hub.stop()
        dovetail_django.server()._fanout._link.stop()
