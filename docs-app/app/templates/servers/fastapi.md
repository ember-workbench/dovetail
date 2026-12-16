# FastAPI

`dovetail-fastapi` is one middleware. It gives a FastAPI or Starlette app the server of
`dovetail-sync`: the protocol, rooms, the store feed, the doc relay, awareness and notifications.

A FastAPI app passes the [conformance suite](conformance.md) over WebSocket, over SSE and over
Socket.IO.

## Install

```bash
pip install dovetail-fastapi
```

```python
from dovetail_fastapi import DovetailMiddleware
from dovetail_sync.server import Server
from fastapi import FastAPI

server = Server(
    authenticate=lambda token: users.get(token),
    authorize=lambda user, room, action: True,
    handle_write=lambda write: {"ok": True},
)

app = FastAPI()
app.add_middleware(DovetailMiddleware, server=server)
```

```bash
uvicorn module:app
```

Dovetail serves the paths under `/dovetail`. Each other path goes to the routes of the app.

## The hooks

The hooks are arguments of `Server`. They have the names of the
[Django settings](django.md#configure-the-hooks), in lower case.

- Each hook can be a function or a coroutine function.
- A plain function runs in the event loop, so it must not block. Use `async def` for a hook
  that reads a database.
- `authorize` allows only when it gives `True`. Without it, each user can join and write each
  room.

## Send from a route

```python
@app.post("/notes/{id}/publish")
async def publish(id: str):
    await server.publish(f"note:{id}", {"data": {"type": "note", "id": id, "attributes": {"title": "One"}}})
```

`server.remove(room, ref)` and `server.notify(user_id, verb=..., actor=..., target=...)` send
the other two messages.

## The options

| Option     | What it is                                                                         |
| ---------- | ---------------------------------------------------------------------------------- |
| `server`   | The `Server` of `dovetail-sync`.                                                   |
| `path`     | The path of the routes. The default is `/dovetail`.                                |
| `limits`   | The [limits of the endpoints](django.md#pick-a-transport).                         |
| `socketio` | `False` removes the Socket.IO endpoint. A dict gives options to `python-socketio`. |
| `bus`      | Carries the SSE frames between processes.                                          |

The routes and the transports are the same as on the [Django page](django.md#pick-a-transport).

## Without an ASGI server

Dovetail keeps one connection open for each client, so it needs asyncio. A WSGI server, as
Gunicorn with sync workers, cannot serve it. There are three ways.

**Put the WSGI app in the FastAPI app.** [a2wsgi](https://pypi.org/project/a2wsgi/) runs a WSGI
app, as Flask, in an ASGI app. Uvicorn then serves the two in one process:

```python
import asyncio
from contextlib import asynccontextmanager

from a2wsgi import WSGIMiddleware

loop = None


@asynccontextmanager
async def lifespan(app):
    global loop
    loop = asyncio.get_running_loop()
    yield


app = FastAPI(lifespan=lifespan)
app.mount("/", WSGIMiddleware(flask_app))
app.add_middleware(DovetailMiddleware, server=server)
```

The WSGI app runs in a thread. To send from it, give the send to the event loop:

```python
@flask_app.post("/notes/<id>")
def save(id):
    document = {"data": {"type": "note", "id": id, "attributes": {"title": "One"}}}
    asyncio.run_coroutine_threadsafe(server.publish(f"note:{id}", document), loop).result()
    return {"ok": True}
```

**Keep the WSGI server, and run Dovetail next to it.** Run the FastAPI app with Uvicorn as a
second process, and make the proxy send `/dovetail` to it. The WSGI process has no `server`, so
it cannot call `publish`. Add a private route to the FastAPI app that calls `server.publish`,
and call that route from the WSGI app.

**Use the server core on another asyncio server.** For aiohttp, Tornado or the `websockets`
library, give each connection to the `Server`. A sink has two methods, and they must not block:

```python
import asyncio

from websockets.asyncio.server import serve


class Sink:
    def __init__(self, socket):
        self.socket = socket
        self.tasks = set()

    def _run(self, work):
        task = asyncio.ensure_future(work)
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)

    def send_text(self, text):
        self._run(self.socket.send(text))

    def close(self, code, reason):
        self._run(self.socket.close(code, reason))


async def handler(socket):
    session = server.connect(Sink(socket))
    try:
        async for text in socket:
            await session.receive(text)
    finally:
        await session.closed()


async def main():
    async with serve(handler, "0.0.0.0", 3000):
        await asyncio.Future()
```

This way has only the WebSocket transport. The SSE routes, the Socket.IO endpoint, the
notification routes and the limits of the endpoints are in `DovetailASGI`.

## The known limits

- The Dovetail routes do not go through the routes, the dependencies or the exception handlers
  of the app. Authenticate in the `authenticate` hook, not with `Depends`.
- A middleware that you add after `DovetailMiddleware` runs before it. Add `CORSMiddleware`
  after it for an SSE client on another origin.
- The memory stores are for development and tests only. For more than one process, give the
  `Server` the stores `docs`, `notifications`, `feed_log` and `fanout`. `dovetail-fastapi` has
  no shared store.
