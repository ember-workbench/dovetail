"""The middleware on a FastAPI app, through the test client of Starlette."""

from dovetail_sync.server import Server
from fastapi import FastAPI
from fastapi.testclient import TestClient

from dovetail_fastapi import DovetailMiddleware


def make_app():
    app = FastAPI()

    @app.get("/health")
    def health():
        return {"ok": True}

    server = Server(authenticate=lambda token: {"id": token}, on_warning=lambda message: None)
    app.add_middleware(DovetailMiddleware, server=server)
    return app


def test_the_websocket_gets_a_welcome():
    with TestClient(make_app()) as client, client.websocket_connect("/dovetail/ws") as socket:
        socket.send_json({"type": "hello", "versions": [1], "token": "ana"})
        assert socket.receive_json()["type"] == "welcome"


def test_the_routes_of_the_app_still_answer():
    with TestClient(make_app()) as client:
        assert client.get("/health").json() == {"ok": True}
        assert client.get("/dovetail/health").status_code == 404


def test_a_dovetail_route_does_not_go_to_the_app():
    with TestClient(make_app()) as client:
        assert client.get("/dovetail/notifications").status_code == 401


def test_the_path_is_an_option():
    app = FastAPI()
    app.add_middleware(DovetailMiddleware, server=Server(on_warning=lambda message: None), path="/live")
    with TestClient(app) as client:
        assert client.get("/live/notifications").status_code == 401
        assert client.get("/dovetail/notifications").status_code == 404


def test_the_hub_stops_with_the_app():
    middleware = DovetailMiddleware(FastAPI(), Server(on_warning=lambda message: None))
    hub = middleware.dovetail.hub
    with TestClient(middleware) as client:
        with client.websocket_connect("/dovetail/ws") as socket:
            socket.send_json({"type": "hello", "versions": [1], "token": "ana"})
            socket.receive_json()
        assert hub._sweeper is not None
    assert hub._sweeper is None
