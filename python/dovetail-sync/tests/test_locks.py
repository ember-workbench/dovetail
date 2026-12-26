import json

import pytest

from dovetail_sync import locks
from dovetail_sync.asgi import DovetailASGI
from dovetail_sync.locks import Keeper, MemoryLockStore
from dovetail_sync.server import Server

from .conftest import connect, zero_log
from .test_asgi import request

NOTE = {"type": "note", "id": "1"}
ANA = {"id": "u1", "name": "Ana"}
BEN = {"id": "u2", "name": "Ben"}
START = 1_796_979_600.0  # 2026-12-11T09:00:00Z
USERS = {"u1": ANA, "u2": BEN}


class Clock:
    def __init__(self):
        self.now = START

    def __call__(self):
        return self.now

    def tick(self, seconds):
        self.now = round(self.now + seconds, 3)


@pytest.fixture
def clock():
    return Clock()


@pytest.fixture
def forbidden():
    return set()


@pytest.fixture
def server(forbidden):
    return Server(
        authenticate=lambda token: USERS.get(token),
        authorize=lambda user, room, action: (user and user["id"], room, action) not in forbidden,
        allow_anonymous=True,
        feed_log=zero_log(),
        on_warning=lambda message: None,
    )


@pytest.fixture
def make(server, clock):
    def build(**options):
        return Keeper(server, clock=clock, otel=None, **options)

    return build


@pytest.fixture
def keeper(make):
    return make()


def lock_of(holder, **attributes):
    return {
        "type": "record-lock",
        "id": "note:1",
        "attributes": {
            "acquiredAt": "2026-12-11T09:00:00.000Z",
            "expiresAt": "2026-12-11T09:00:30.000Z",
            "ttl": 30_000,
            "holderName": holder["name"],
            "traceparent": None,
            **attributes,
        },
        "relationships": {
            "holder": {"data": {"type": "user", "id": holder["id"]}},
            "target": {"data": NOTE},
        },
    }


def ops(wire):
    found = [op for frame in wire.frames if frame["type"] == "feed" for op in frame["ops"]]
    wire.frames.clear()
    return found


class TestContract:
    def test_has_a_type_an_id_and_a_room_for_each_record(self):
        assert locks.TYPE == "record-lock"
        assert locks.lock_id(NOTE) == "note:1"
        assert locks.room({"type": "note", "id": 7}) == "lock:note:7"
        with pytest.raises(ValueError, match="type and an id"):
            locks.room({"type": "note", "id": ""})


class TestKeeper:
    async def test_gives_the_lock_of_a_free_record_and_sends_it_to_the_lock_room(self, server, keeper):
        _, wire, _ = await connect(server, "u2", "lock:note:1")
        assert await keeper.acquire(NOTE, ANA) == {"ok": True, "lock": lock_of(ANA)}
        assert ops(wire) == [{"op": "upsert", "document": {"data": lock_of(ANA)}}]
        assert await keeper.get(NOTE) == lock_of(ANA)
        assert await keeper.held_by(NOTE, ANA) is True
        assert await keeper.held_by(NOTE, BEN) is False

    async def test_refuses_a_second_user_and_tells_who_has_the_lock(self, keeper, clock):
        await keeper.acquire(NOTE, ANA)
        clock.tick(10)
        assert await keeper.acquire(NOTE, BEN) == {"ok": False, "lock": lock_of(ANA, ttl=20_000)}

    async def test_renews_the_lock_of_its_holder_and_keeps_the_time_of_the_start(self, keeper, clock):
        await keeper.acquire(NOTE, ANA)
        clock.tick(10)
        renewed = lock_of(ANA, expiresAt="2026-12-11T09:00:40.000Z")
        assert await keeper.acquire(NOTE, ANA) == {"ok": True, "lock": renewed}

    async def test_lets_the_lock_end_when_the_holder_does_not_renew_it(self, make, clock):
        keeper = make(ttl=5)
        await keeper.acquire(NOTE, ANA)
        clock.tick(4.999)
        assert await keeper.held_by(NOTE, ANA) is True
        clock.tick(0.001)
        assert await keeper.get(NOTE) is None
        result = await keeper.acquire(NOTE, BEN)
        assert result["ok"] is True
        assert result["lock"]["attributes"]["acquiredAt"] == "2026-12-11T09:00:05.000Z"

    async def test_releases_the_lock_of_its_holder_only_and_sends_the_remove(self, server, keeper):
        _, wire, _ = await connect(server, "u2", "lock:note:1")
        await keeper.acquire(NOTE, ANA)
        assert await keeper.release(NOTE, BEN) is False
        assert await keeper.release(NOTE, ANA) is True
        assert await keeper.get(NOTE) is None
        assert ops(wire)[-1] == {"op": "delete", "ref": {"type": "record-lock", "id": "note:1"}}
        assert await keeper.release(NOTE, ANA) is False

    async def test_takes_the_lock_from_its_holder(self, keeper, clock):
        await keeper.acquire(NOTE, ANA)
        clock.tick(1)
        taken = lock_of(BEN, acquiredAt="2026-12-11T09:00:01.000Z", expiresAt="2026-12-11T09:00:31.000Z")
        assert await keeper.take_over(NOTE, BEN) == {"ok": True, "lock": taken}
        assert await keeper.held_by(NOTE, ANA) is False

    async def test_gives_the_lock_to_a_member_that_joins_the_lock_room(self, server, keeper, clock):
        await keeper.acquire(NOTE, ANA)
        clock.tick(12)
        _, wire, _ = await connect(server, "u2", "lock:note:1")
        assert ops(wire) == [{"op": "upsert", "document": {"data": lock_of(ANA, ttl=18_000)}}]
        _, other, _ = await connect(server, "u2", "lock:note:2")
        assert ops(other) == []
        keeper.stop()
        _, late, _ = await connect(server, "u2", "lock:note:1")
        assert ops(late) == []

    async def test_takes_users_that_are_objects_and_a_name_from_the_host(self, make):
        class User:
            id = 7
            name = "Cy"

        result = await make().acquire(NOTE, User())
        assert result["lock"]["relationships"]["holder"]["data"] == {"type": "user", "id": "7"}
        assert result["lock"]["attributes"]["holderName"] == "Cy"
        named = make(holder_name=lambda user: f"{user['name']}!", store=MemoryLockStore())
        assert (await named.acquire(NOTE, ANA))["lock"]["attributes"]["holderName"] == "Ana!"

    async def test_uses_a_store_that_the_processes_share(self, make):
        store = MemoryLockStore()
        one, two = make(store=store), make(store=store)
        await one.acquire(NOTE, ANA)
        assert (await two.acquire(NOTE, BEN))["ok"] is False
        assert await two.held_by(NOTE, ANA) is True


class FakeSpan:
    def __init__(self, entry):
        self.entry = entry

    def __enter__(self):
        return self

    def __exit__(self, *error):
        return False

    def set_attribute(self, key, value):
        self.entry["attributes"][key] = value


class FakeOtel:
    def __init__(self):
        self.spans = []
        self.trace = self
        self.propagate = self

    def get_tracer(self, name):
        return self

    def start_as_current_span(self, name, attributes=None):
        entry = {"name": name, "attributes": dict(attributes or {})}
        self.spans.append(entry)
        return FakeSpan(entry)

    def inject(self, carrier):
        carrier["traceparent"] = "00-aaaa-bbbb-01"


class TestOpenTelemetry:
    async def test_keeps_the_trace_on_the_lock_and_makes_a_span_for_each_action(self, server, clock):
        otel = FakeOtel()
        keeper = Keeper(server, clock=clock, otel=otel)
        result = await keeper.acquire(NOTE, ANA)
        assert result["lock"]["attributes"]["traceparent"] == "00-aaaa-bbbb-01"
        await keeper.acquire(NOTE, BEN)
        await keeper.release(NOTE, ANA)
        assert otel.spans == [
            {
                "name": "lock acquire",
                "attributes": {"dovetail.lock.id": "note:1", "dovetail.lock.outcome": "acquired"},
            },
            {
                "name": "lock acquire",
                "attributes": {"dovetail.lock.id": "note:1", "dovetail.lock.outcome": "locked"},
            },
            {
                "name": "lock release",
                "attributes": {"dovetail.lock.id": "note:1", "dovetail.lock.outcome": "released"},
            },
        ]


class TestEndpoint:
    @pytest.fixture
    def post(self, server, keeper):
        app = DovetailASGI(server, socketio=False, locks=keeper)

        async def send(token, body, method="POST"):
            headers = {"authorization": f"Bearer {token}"} if token else {}
            text = body if isinstance(body, bytes) else json.dumps(body).encode()
            return await request(app, method, "/locks", body=text, headers=headers)

        return send

    async def test_takes_renews_and_releases_a_lock_for_the_user_of_the_token(self, post, keeper):
        assert await post("u1", {"action": "acquire", "target": NOTE}) == (200, {"data": lock_of(ANA)})
        assert (await post("u1", {"action": "acquire", "target": NOTE}))[0] == 200
        assert await post("u1", {"action": "release", "target": NOTE}) == (200, {"data": None})
        assert await keeper.get(NOTE) is None

    async def test_answers_409_with_the_lock_when_another_user_has_it(self, post):
        await post("u1", {"action": "acquire", "target": NOTE})
        assert await post("u2", {"action": "acquire", "target": NOTE}) == (
            409,
            {
                "errors": [{"status": "409", "code": "locked", "title": "Another user has the lock"}],
                "meta": {"lock": lock_of(ANA)},
            },
        )
        assert (await post("u2", {"action": "release", "target": NOTE}))[0] == 409

    async def test_refuses_a_request_with_no_user_or_with_no_right_to_write(self, post, forbidden):
        forbidden.add(("u2", "lock:note:1", "write"))
        assert (await post(None, {"action": "acquire", "target": NOTE}))[0] == 401
        assert (await post("bad", {"action": "acquire", "target": NOTE}))[0] == 401
        assert (await post("u2", {"action": "acquire", "target": NOTE}))[0] == 403
        assert (await post("u1", {"action": "acquire", "target": NOTE}))[0] == 200

    async def test_refuses_a_request_that_is_not_valid(self, post):
        assert (await post("u1", b"{"))[0] == 400
        assert (await post("u1", b"\xff"))[0] == 400
        assert (await post("u1", {"action": "steal", "target": NOTE}))[0] == 400
        assert (await post("u1", {"action": "acquire", "target": {"type": "note"}}))[0] == 400
        assert (await post("u1", {"action": "acquire", "target": {"type": "a:b", "id": "1"}}))[0] == 400
        assert (await post("u1", {"action": "acquire", "target": NOTE, "more": "x" * 5000}))[0] == 413
        assert (await post("u1", {"action": "acquire", "target": NOTE}, method="GET"))[0] == 405

    async def test_lets_a_user_take_the_lock_over_only_when_the_host_says_so(self, server, make, post):
        await post("u1", {"action": "acquire", "target": NOTE})
        assert (await post("u2", {"action": "take-over", "target": NOTE}))[0] == 403
        open_keeper = make(can_take_over=lambda user, lock: user["id"] == "u2" and lock is not None)
        app = DovetailASGI(server, socketio=False, locks=open_keeper)
        headers = {"authorization": "Bearer u2"}
        await open_keeper.acquire(NOTE, ANA)
        body = json.dumps({"action": "take-over", "target": NOTE}).encode()
        status, answer = await request(app, "POST", "/locks", body=body, headers=headers)
        assert status == 200
        assert answer["data"]["relationships"]["holder"]["data"]["id"] == "u2"

    async def test_has_no_lock_route_with_no_keeper(self, server):
        app = DovetailASGI(server, socketio=False)
        assert (await request(app, "POST", "/locks", body=b"{}"))[0] == 404
