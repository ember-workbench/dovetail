import asyncio

import pytest

from dovetail_sync import audit
from dovetail_sync.audit import REDACTED, Conflict, MemoryAuditStore, Trail

from .conftest import connect

NOTE = {"type": "note", "id": "1"}
ANA = {"type": "user", "id": "u1"}


class SlowStore(MemoryAuditStore):
    """A store with coroutines, as a store in a database: another event can run in each call."""

    async def last(self, target):
        found = super().last(target)
        await asyncio.sleep(0)
        return found

    async def append(self, event, rooms):
        await asyncio.sleep(0)
        super().append(event, rooms)


@pytest.fixture
def store():
    return MemoryAuditStore()


@pytest.fixture
def make(server, store):
    def build(**options):
        ids = iter(f"e{n}" for n in range(1, 100))
        options.setdefault("store", store)
        return Trail(server, clock=lambda: 1_796_979_600.0, id=lambda: next(ids), otel=None, **options)

    return build


@pytest.fixture
def trail(make):
    return make()


def seen(wire):
    found = []
    for frame in wire.frames:
        if frame["type"] == "feed":
            for op in frame["ops"]:
                data = op["document"]["data"]
                found.extend(data if isinstance(data, list) else [data])
    wire.frames.clear()
    return found


def actions(events):
    return [event["attributes"]["action"] for event in events]


class TestContract:
    def test_has_a_type_and_a_room_for_each_record(self):
        assert audit.TYPE == "audit-event"
        assert audit.room(NOTE) == "audit:note:1"
        assert audit.room({"type": "note", "id": 7}) == "audit:note:7"
        with pytest.raises(ValueError):
            audit.room({"type": "note", "id": ""})

    def test_makes_the_same_hash_as_the_node_server(self):
        event = {
            "type": "audit-event",
            "id": "e1",
            "attributes": {
                "action": "updated",
                "at": "2026-12-11T09:00:00.000Z",
                "changes": {"title": ["Plan", 'Plan "B" é\n/'], "count": [1, 2.5], "done": [False, None]},
                "summary": "Ana changed the title",
                "metadata": {"ip": "10.0.0.1", "tags": ["a", {"z": 1, "a": 2}]},
                "seq": 2,
                "previousHash": "abc",
                "hash": "",
                "traceparent": "00-x-01",
            },
            "relationships": {"actor": {"data": ANA}, "target": {"data": NOTE}},
        }
        assert audit.hash_of(event) == "807ebcaf2c71480e3b55293078ab17468b5a39c6a0113bc8b5d64aef707bdda3"


class TestRecord:
    async def test_records_an_event_and_sends_it_to_the_audit_room_of_the_record(self, server, trail):
        _, wire, _ = await connect(server, "u1", room="audit:note:1")
        event = await trail.record(
            "updated",
            actor=ANA,
            target={"type": "note", "id": 1},
            changes={"title": ("Plan", "Plan B")},
            summary="Ana changed the title",
            metadata={"ip": "10.0.0.1"},
        )
        assert event == {
            "type": "audit-event",
            "id": "e1",
            "attributes": {
                "action": "updated",
                "at": "2026-12-11T09:00:00.000Z",
                "changes": {"title": ["Plan", "Plan B"]},
                "summary": "Ana changed the title",
                "metadata": {"ip": "10.0.0.1"},
                "seq": 1,
                "previousHash": None,
                "hash": audit.hash_of(event),
                "traceparent": None,
            },
            "relationships": {"actor": {"data": ANA}, "target": {"data": NOTE}},
        }
        assert len(event["attributes"]["hash"]) == 64
        assert seen(wire) == [event]

    async def test_records_an_action_of_the_system_to_the_rooms_of_the_app(self, server, trail):
        _, team, _ = await connect(server, "u1", room="team:7")
        _, ops, _ = await connect(server, "u1", room="ops")
        event = await trail.record("archived", target=NOTE, rooms=["team:7", "ops"])
        assert event["relationships"]["actor"]["data"] is None
        assert (event["attributes"]["changes"], event["attributes"]["metadata"]) == (None, {})
        assert actions(seen(team)) == ["archived"]
        await trail.record("restored", target=NOTE, rooms="ops")
        assert actions(seen(ops)) == ["archived", "restored"]
        assert seen(team) == []

    async def test_makes_a_chain_for_each_record_also_for_events_at_the_same_time(self, make):
        trail = make(store=SlowStore())
        events = await asyncio.gather(
            trail.record("created", target=NOTE),
            trail.record("updated", target=NOTE),
            trail.record("created", target={"type": "note", "id": "2"}),
            trail.record("deleted", target=NOTE),
        )
        assert sorted(e["attributes"]["seq"] for e in events) == [1, 1, 2, 3]
        assert await trail.verify(NOTE) == {"ok": True, "count": 3}
        assert await trail.verify({"type": "note", "id": "none"}) == {"ok": True, "count": 0}

    async def test_makes_the_event_again_when_another_process_took_its_place(self, make, store):
        taken = [2]
        append = store.append

        def contested(event, rooms):
            if taken[0]:
                taken[0] -= 1
                other = {**event, "id": f"other{taken[0]}", "attributes": dict(event["attributes"])}
                other["attributes"]["hash"] = audit.hash_of(other)
                append(other, rooms)
                raise Conflict
            append(event, rooms)

        store.append = contested
        trail = make()
        assert (await trail.record("created", target=NOTE))["attributes"]["seq"] == 3
        assert await trail.verify(NOTE) == {"ok": True, "count": 3}

        def refuse(event, rooms):
            raise Conflict

        store.append = refuse
        with pytest.raises(Conflict):
            await trail.record("updated", target=NOTE)

    async def test_keeps_the_values_of_secret_fields_out_of_an_event(self, trail):
        changes = {"name": ["Ana", "Ana L"], "password_digest": ["a", "b"], "apiToken": [None, "t"]}
        event = await trail.record("updated", target=ANA, changes=changes)
        assert event["attributes"]["changes"] == {
            "name": ["Ana", "Ana L"],
            "password_digest": [REDACTED, REDACTED],
            "apiToken": [REDACTED, REDACTED],
        }

    async def test_takes_the_names_of_the_secret_fields_or_a_function(self, make):
        changes = {"ssn": ["1", "2"], "password": ["a", "b"]}
        named = await make(redact=["ssn"]).record("updated", target=NOTE, changes=changes)
        assert named["attributes"]["changes"] == {"ssn": [REDACTED, REDACTED], "password": ["a", "b"]}
        none = await make(redact=lambda field: False, store=MemoryAuditStore()).record(
            "updated", target=NOTE, changes=changes
        )
        assert none["attributes"]["changes"] == changes

    async def test_keeps_the_trace_of_the_code_that_did_the_action(self, server):
        class Otel:
            propagate = None

            def inject(self, carrier):
                carrier["traceparent"] = "00-abc-01"

        otel = Otel()
        otel.propagate = otel
        trail = Trail(server, otel=otel)
        assert (await trail.record("created", target=NOTE))["attributes"]["traceparent"] == "00-abc-01"
        given = await trail.record("updated", target=NOTE, traceparent="00-x-01")
        assert given["attributes"]["traceparent"] == "00-x-01"
        assert Trail(server).stop() is None


class TestLateMembers:
    async def test_gives_the_newest_events_to_a_member_that_joins_the_oldest_first(self, server, make):
        trail = make(snapshot=2)
        for action in ("created", "updated", "archived"):
            await trail.record(action, target=NOTE)
        _, wire, _ = await connect(server, "u1", room="audit:note:1")
        assert actions(seen(wire)) == ["updated", "archived"]
        _, other, _ = await connect(server, "u1", room="audit:note:2")
        assert seen(other) == []

    async def test_sends_no_snapshot_when_the_app_turns_it_off_and_stops(self, server, make):
        trail = make(snapshot=0)
        await trail.record("created", target=NOTE)
        _, wire, _ = await connect(server, "u1", room="audit:note:1")
        assert seen(wire) == []
        stopped = make(store=MemoryAuditStore())
        await stopped.record("created", target={"type": "note", "id": "9"})
        stopped.stop()
        _, wire, _ = await connect(server, "u1", room="audit:note:9")
        assert seen(wire) == []


class TestList:
    async def test_lists_the_events_of_a_room_in_pages_the_newest_first(self, trail):
        for action in "abcde":
            await trail.record(action, target=NOTE)
        assert actions(await trail.list("audit:note:1", limit=2)) == ["e", "d"]
        assert actions(await trail.list("audit:note:1", limit=2, before="e4")) == ["c", "b"]
        assert await trail.list("audit:note:1", before="e1") == []
        assert actions(await trail.list("audit:note:1")) == ["e", "d", "c", "b", "a"]
        assert await trail.list("audit:note:1", before="none") == []

    async def test_takes_a_store_with_coroutine_methods(self, server):
        class Slow(MemoryAuditStore):
            async def last(self, target):
                return super().last(target)

            async def append(self, event, rooms):
                super().append(event, rooms)

            async def list(self, room, limit=50, before=None):
                return super().list(room, limit, before)

            async def chain(self, target):
                return super().chain(target)

        trail = Trail(server, store=Slow(), otel=None)
        await trail.record("created", target=NOTE)
        await trail.record("updated", target=NOTE)
        assert actions(await trail.list("audit:note:1")) == ["updated", "created"]
        assert await trail.verify(NOTE) == {"ok": True, "count": 2}
        _, wire, _ = await connect(server, "u1", room="audit:note:1")
        assert actions(seen(wire)) == ["created", "updated"]


class TestVerify:
    @pytest.fixture
    async def chain(self, trail, store):
        for action in ("created", "updated", "archived"):
            await trail.record(action, target=NOTE)
        return store.chain(NOTE)

    def test_finds_a_changed_event(self, chain):
        chain[1]["attributes"]["changes"] = {"title": ["a", "b"]}
        assert audit.verify(chain) == {"ok": False, "count": 3, "seq": 2, "id": "e2", "reason": "hash"}

    def test_finds_a_removed_event(self, chain):
        assert audit.verify([chain[0], chain[2]])["reason"] == "order"

    def test_finds_an_event_with_a_wrong_link(self, chain):
        chain[2]["attributes"]["previousHash"] = chain[0]["attributes"]["hash"]
        chain[2]["attributes"]["hash"] = audit.hash_of(chain[2])
        result = audit.verify(chain)
        assert (result["ok"], result["seq"], result["reason"]) == (False, 3, "link")

    def test_does_not_cover_the_trace_with_the_hash(self, chain):
        chain[0]["attributes"]["traceparent"] = "00-other-01"
        assert audit.verify(chain) == {"ok": True, "count": 3}
