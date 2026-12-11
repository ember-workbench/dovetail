import decimal

import pytest
from asgiref.sync import sync_to_async
from django.core.exceptions import ImproperlyConfigured
from django.db import transaction
from dovetail_sync.audit import MemoryAuditStore

import dovetail_django
from dovetail_django import audit
from dovetail_django.models import AuditEvent, AuditEventRoom
from tests.app.models import Draft, Invoice, User
from tests.conftest import connect


@sync_to_async
def run(work):
    return work()


async def events(room):
    return (await audit.alist(room))[::-1]


async def actions(room):
    return [event["attributes"]["action"] for event in await events(room)]


class TestModels:
    async def test_records_a_create_an_update_and_a_delete_in_the_database(self):
        def work():
            with audit.acting({"type": "user", "id": "u1"}):
                invoice = Invoice.objects.create(number="A-1", amount=decimal.Decimal("9.50"))
            pk = invoice.pk
            invoice.state = "sent"
            invoice.save()
            invoice.delete()
            return pk

        pk = await run(work)
        room = f"audit:invoice:{pk}"
        created, updated, deleted = await events(room)
        assert await actions(room) == ["created", "updated", "deleted"]
        assert created["relationships"] == {
            "actor": {"data": {"type": "user", "id": "u1"}},
            "target": {"data": {"type": "invoice", "id": str(pk)}},
        }
        assert created["attributes"]["changes"] == {"number": [None, "A-1"], "amount": [None, "9.50"]}
        assert updated["attributes"]["changes"] == {"state": ["draft", "sent"]}
        assert updated["relationships"]["actor"]["data"] is None
        assert deleted["attributes"]["changes"] is None
        assert await audit.averify({"type": "invoice", "id": pk}) == {"ok": True, "count": 3}
        assert await AuditEvent.objects.acount() == 3

    async def test_sees_the_changes_of_a_record_that_it_loaded(self):
        def work():
            pk = Invoice.objects.create(number="A-2").pk
            loaded = Invoice.objects.get(pk=pk)
            loaded.number = "A-2b"
            loaded.save()
            loaded.save()
            return pk

        pk = await run(work)
        found = await events(f"audit:invoice:{pk}")
        assert [e["attributes"]["action"] for e in found] == ["created", "updated"]
        assert found[1]["attributes"]["changes"] == {"number": ["A-2", "A-2b"]}

    async def test_takes_a_record_as_the_actor(self):
        def work():
            user = User.objects.create(name="Ana")
            with audit.acting(user):
                return user.pk, Invoice.objects.create(number="A-3", team=user).pk

        user, pk = await run(work)
        (created,) = await events(f"audit:invoice:{pk}")
        assert created["relationships"]["actor"]["data"] == {"type": "user", "id": str(user)}
        assert created["attributes"]["changes"]["teamId"] == [None, user]
        assert audit.actor() is None

    async def test_keeps_the_value_of_a_secret_field_out_of_the_events(self):
        pk = await run(lambda: Invoice.objects.create(number="A-4", api_token="t0p").pk)
        (created,) = await events(f"audit:invoice:{pk}")
        assert created["attributes"]["changes"]["apiToken"] == [audit.REDACTED, audit.REDACTED]
        assert "t0p" not in str([row.payload async for row in AuditEvent.objects.all()])

    async def test_takes_the_fields_the_type_the_rooms_the_actor_and_the_metadata(self):
        def work():
            draft = Draft.objects.create(title="Plan", body="two words", owner_id="u9")
            draft.body = "three words now"
            draft.save()
            draft.title = "Plan B"
            draft.save()
            return draft.pk

        pk = await run(work)
        assert await actions(f"audit:doc:{pk}") == ["created", "updated"]
        assert await actions("team:1") == ["created", "updated"]
        last = (await events(f"audit:doc:{pk}"))[-1]
        assert last["attributes"]["changes"] == {"title": ["Plan", "Plan B"]}
        assert last["attributes"]["metadata"] == {"words": 3}
        assert last["relationships"]["actor"]["data"] == {"type": "user", "id": "u9"}

    async def test_records_nothing_for_a_transaction_that_rolls_back(self):
        def work():
            try:
                with transaction.atomic():
                    Invoice.objects.create(number="A-5")
                    raise RuntimeError("stop")
            except RuntimeError:
                pass

        await run(work)
        assert await AuditEvent.objects.acount() == 0

    async def test_records_from_the_async_orm(self):
        invoice = await Invoice.objects.acreate(number="A-6")
        invoice.state = "paid"
        await invoice.asave()
        assert await actions(f"audit:invoice:{invoice.pk}") == ["created", "updated"]


class TestLive:
    async def test_sends_each_event_to_the_room_and_the_newest_to_a_late_member(self):
        pk = await run(lambda: Invoice.objects.create(number="A-7").pk)
        _, wire = await connect(dovetail_django.server(), room=f"audit:invoice:{pk}")
        first = await wire.next()
        assert [e["attributes"]["action"] for e in first["ops"][0]["document"]["data"]] == ["created"]
        await run(lambda: Invoice.objects.filter(pk=pk).first().delete())
        live = await wire.next()
        assert live["ops"][0]["document"]["data"]["attributes"]["seq"] == 2


class TestApi:
    async def test_records_through_the_module_in_async_and_in_sync_code(self):
        event = await audit.arecord("approved", target={"type": "invoice", "id": 9})
        assert (event["attributes"]["action"], event["attributes"]["seq"]) == ("approved", 1)

        def work():
            with audit.acting({"type": "user", "id": "u2"}):
                return audit.record("paid", target={"type": "invoice", "id": 9}, summary="Paid in full")

        paid = await run(work)
        assert paid["attributes"]["seq"] == 2
        assert paid["relationships"]["actor"]["data"] == {"type": "user", "id": "u2"}
        with pytest.raises(RuntimeError, match="is for sync code"):
            audit.record("paid", target={"type": "invoice", "id": 9})

    async def test_takes_its_options_from_the_settings(self, configure):
        store = MemoryAuditStore()
        configure(AUDIT={"STORE": store, "REDACT": ["number"], "SNAPSHOT": 0})
        event = await audit.arecord("updated", target={"type": "x", "id": 1}, changes={"number": [1, 2]})
        assert event["attributes"]["changes"] == {"number": [audit.REDACTED, audit.REDACTED]}
        assert len(store.chain({"type": "x", "id": "1"})) == 1
        assert await AuditEvent.objects.acount() == 0

    async def test_refuses_an_unknown_setting(self, configure):
        configure(AUDITS={})
        with pytest.raises(ImproperlyConfigured):
            audit.trail()


class TestMiddleware:
    class Request:
        def __init__(self, user):
            self.user = user

    class Person:
        pk = 5
        is_authenticated = True

    class Guest:
        is_authenticated = False

    def test_makes_the_user_of_a_request_the_actor(self):
        seen = []
        middleware = audit.ActorMiddleware(lambda request: seen.append(audit.actor()) or "response")
        person = self.Person()
        assert middleware(self.Request(person)) == "response"
        middleware(self.Request(self.Guest()))
        middleware(object())
        assert seen == [person, None, None]
        assert audit.actor() is None

    async def test_works_as_async_middleware(self):
        seen = []

        async def view(request):
            seen.append(audit.actor())
            return "response"

        person = self.Person()
        assert await audit.ActorMiddleware(view)(self.Request(person)) == "response"
        assert seen == [person]


TARGET = {"type": "note", "id": "1"}


class TestModelAuditStore:
    def event(self, id, seq):
        return {
            "type": "audit-event",
            "id": id,
            "attributes": {"action": id, "seq": seq},
            "relationships": {"target": {"data": TARGET}},
        }

    async def test_keeps_the_chain_of_a_record_and_the_events_of_each_room(self):
        store = audit.ModelAuditStore()
        await store.append(self.event("a", 1), ["r1"])
        await store.append(self.event("b", 2), ["r1", "r2"])
        await store.append(self.event("c", 3), ["r1"])
        assert (await store.last(TARGET))["id"] == "c"
        assert await store.last({"type": "note", "id": "2"}) is None
        assert [e["id"] for e in await store.chain(TARGET)] == ["a", "b", "c"]
        assert [e["id"] for e in await store.list("r1")] == ["c", "b", "a"]
        assert [e["id"] for e in await store.list("r1", 1, "c")] == ["b"]
        assert [e["id"] for e in await store.list("r2")] == ["b"]
        assert await store.list("r1", before="none") == []

    async def test_refuses_a_second_event_at_one_place_and_keeps_none_of_its_rows(self):
        store = audit.ModelAuditStore()
        await store.append(self.event("a", 1), ["r1"])
        with pytest.raises(audit.Conflict):
            await store.append(self.event("b", 1), ["r1"])
        assert [e["id"] for e in await store.list("r1")] == ["a"]
        assert await AuditEventRoom.objects.acount() == 1
