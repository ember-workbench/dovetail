import contextlib

import pytest

from dovetail_sync import jobs
from dovetail_sync.jobs import MemoryJobStore, Tracker

from .conftest import connect


class Clock:
    def __init__(self):
        self.now = 1796990400.0

    def __call__(self):
        return self.now


@pytest.fixture
def clock():
    return Clock()


@pytest.fixture
def tracker(server, clock):
    ids = iter(f"j{n}" for n in range(1, 100))
    return Tracker(server, clock=clock, id=lambda: next(ids), otel=None)


def seen(wire):
    """The jobs that a wire got, and takes them off the wire."""
    found = [
        op["document"]["data"] for frame in wire.frames if frame["type"] == "feed" for op in frame["ops"]
    ]
    wire.frames.clear()
    return found


def states(wire):
    return [job["attributes"]["state"] for job in seen(wire)]


class TestContract:
    def test_gives_the_room_of_a_job(self):
        assert jobs.room("j1") == "job:j1"
        with pytest.raises(ValueError):
            jobs.room("")

    def test_has_the_type_and_the_states_of_the_protocol(self):
        assert jobs.TYPE == "job"
        assert jobs.STATES == ("queued", "running", "succeeded", "failed", "cancelled")


class TestStart:
    async def test_publishes_a_queued_job_to_its_own_room(self, server, tracker):
        _, wire, _ = await connect(server, "u1", room="job:j1")
        job = await tracker.start("export")
        assert job.id == "j1"
        assert seen(wire) == [
            {
                "type": "job",
                "id": "j1",
                "attributes": {
                    "name": "export",
                    "state": "queued",
                    "progress": None,
                    "done": None,
                    "total": None,
                    "message": None,
                    "log": [],
                    "queuedAt": "2026-12-11T12:00:00.000Z",
                    "startedAt": None,
                    "finishedAt": None,
                    "error": None,
                    "result": None,
                    "traceparent": None,
                },
            }
        ]

    async def test_takes_an_id_rooms_a_total_a_message_and_more_attributes(self, server, tracker):
        _, one, _ = await connect(server, "u1", room="user:u1")
        _, two, _ = await connect(server, "u1", room="exports")
        job = await tracker.start(
            "export",
            id=7,
            rooms=["user:u1", "exports"],
            total=20,
            message="Waiting",
            attributes={"queue": "low"},
        )
        attributes = job.resource["attributes"]
        assert job.id == "7"
        assert (attributes["total"], attributes["done"], attributes["progress"]) == (20, 0, 0)
        assert (attributes["message"], attributes["queue"]) == ("Waiting", "low")
        assert [j["id"] for j in seen(one)] == ["7"]
        assert [j["id"] for j in seen(two)] == ["7"]

    async def test_takes_one_room_as_a_string(self, server, tracker):
        _, wire, _ = await connect(server, "u1", room="user:u1")
        await tracker.start("export", rooms="user:u1")
        assert states(wire) == ["queued"]

    async def test_does_not_let_more_attributes_change_the_contract(self, tracker):
        job = await tracker.start("export", attributes={"state": "succeeded", "queue": "low"})
        assert job.resource["attributes"]["state"] == "queued"


class TestChanges:
    async def test_runs_and_sets_the_start_time_one_time(self, server, tracker, clock):
        _, wire, _ = await connect(server, "u1", room="job:j1")
        job = await tracker.start("export")
        clock.now += 2
        await job.running("Reading")
        clock.now += 2
        await job.running()
        last = seen(wire)[-1]["attributes"]
        assert (last["state"], last["message"]) == ("running", "Reading")
        assert last["startedAt"] == "2026-12-11T12:00:02.000Z"

    async def test_takes_progress_as_a_part_or_as_units(self, tracker, clock):
        job = await tracker.start("export")
        await job.progress(0.25)
        attributes = job.resource["attributes"]
        assert (attributes["state"], attributes["progress"], attributes["done"]) == ("running", 0.25, None)
        await job.progress(5, 20, "Row 5")
        assert (attributes["done"], attributes["total"], attributes["progress"]) == (5, 20, 0.25)
        assert attributes["message"] == "Row 5"
        await job.progress(7)
        assert attributes["progress"] == 1
        await job.progress(-1)
        assert attributes["progress"] == 0
        await job.progress(float("nan"))
        assert attributes["progress"] == 0
        await job.progress(1, 0)
        assert attributes["progress"] == 0

    async def test_publishes_progress_and_log_lines_at_most_one_time_in_each_interval(
        self, server, tracker, clock
    ):
        _, wire, _ = await connect(server, "u1", room="job:j1")
        job = await tracker.start("export")
        await job.progress(1, 10)
        await job.progress(2, 10)
        await job.log("a line")
        assert [j["attributes"]["done"] for j in seen(wire)] == [None, 1]
        clock.now += 0.2
        await job.progress(3, 10)
        assert [(j["attributes"]["done"], j["attributes"]["log"]) for j in seen(wire)] == [(3, ["a line"])]
        await job.progress(4, 10)
        await job.succeed()
        last = seen(wire)
        assert [(j["attributes"]["state"], j["attributes"]["done"]) for j in last] == [("succeeded", 10)]

    async def test_keeps_the_last_log_lines(self, server, clock):
        tracker = Tracker(server, clock=clock, log_lines=2, otel=None)
        job = await tracker.start("export")
        for line in ("one", "two", 3):
            await job.log(line)
        assert job.resource["attributes"]["log"] == ["two", "3"]

    async def test_succeeds_with_a_result(self, tracker, clock):
        job = await tracker.start("export", total=4)
        clock.now += 3
        await job.succeed({"url": "/exports/1"})
        attributes = job.resource["attributes"]
        assert (attributes["state"], attributes["progress"], attributes["done"]) == ("succeeded", 1, 4)
        assert attributes["result"] == {"url": "/exports/1"}
        assert attributes["finishedAt"] == "2026-12-11T12:00:03.000Z"

    async def test_keeps_a_result_that_is_not_json_off_the_job(self, tracker):
        job = await tracker.start("export")
        await job.succeed({"when": object()})
        assert job.resource["attributes"]["result"] is None

    async def test_fails_with_the_message_of_the_error_only(self, tracker):
        job = await tracker.start("export")
        await job.fail(ValueError("no rows"))
        assert (job.resource["attributes"]["state"], job.resource["attributes"]["error"]) == (
            "failed",
            "no rows",
        )
        other = await tracker.start("export")
        await other.fail("stopped")
        assert other.resource["attributes"]["error"] == "stopped"

    async def test_cancels_and_does_not_change_a_finished_job(self, server, tracker):
        _, wire, _ = await connect(server, "u1", room="job:j1")
        job = await tracker.start("export")
        await job.cancel()
        await job.progress(0.5)
        await job.succeed()
        await job.fail("late")
        assert states(wire) == ["queued", "cancelled"]
        assert job.resource["attributes"]["progress"] is None

    async def test_publishes_a_copy_of_the_job(self, server, tracker):
        _, wire, _ = await connect(server, "u1", room="job:j1")
        job = await tracker.start("export")
        sent = seen(wire)[0]
        await job.log("later")
        assert sent["attributes"]["log"] == []


class TestRun:
    async def test_runs_the_work_and_succeeds_with_its_result(self, server, tracker):
        _, wire, _ = await connect(server, "u1", room="user:u1")

        async def work(job):
            await job.progress(1, 2)
            return {"rows": 2}

        assert await tracker.run(work, "export", rooms="user:u1") == {"rows": 2}
        found = seen(wire)
        assert [j["attributes"]["state"] for j in found] == ["queued", "running", "succeeded"]
        assert found[-1]["attributes"]["result"] == {"rows": 2}

    async def test_takes_work_that_is_a_plain_function(self, tracker):
        assert await tracker.run(lambda job: 5, "sum") == 5
        assert tracker.get("j1")["attributes"]["state"] == "succeeded"

    async def test_fails_the_job_and_raises_the_error_of_the_work(self, tracker):
        async def work(job):
            raise RuntimeError("no disk")

        with pytest.raises(RuntimeError, match="no disk"):
            await tracker.run(work, "export")
        attributes = tracker.get("j1")["attributes"]
        assert (attributes["state"], attributes["error"]) == ("failed", "no disk")


class TestLateMembers:
    async def test_gives_the_jobs_of_a_room_to_a_member_that_joins_later(self, server, tracker):
        job = await tracker.start("export", rooms="user:u1")
        await tracker.start("import", rooms="user:u2")
        await job.progress(1, 4)
        _, wire, _ = await connect(server, "u1", room="user:u1")
        found = seen(wire)
        assert [(j["attributes"]["name"], j["attributes"]["done"]) for j in found] == [("export", 1)]

    async def test_keeps_a_finished_job_for_a_time_and_a_job_in_work_with_no_limit(
        self, server, tracker, clock
    ):
        done = await tracker.start("export", rooms="user:u1")
        await tracker.start("import", rooms="user:u1")
        await done.succeed()
        clock.now += 299
        _, wire, _ = await connect(server, "u1", room="user:u1")
        assert len(seen(wire)) == 2
        clock.now += 2
        _, wire, _ = await connect(server, "u1", room="user:u1")
        assert [j["attributes"]["name"] for j in seen(wire)] == ["import"]

    async def test_stops(self, server, tracker):
        await tracker.start("export", rooms="user:u1")
        tracker.stop()
        _, wire, _ = await connect(server, "u1", room="user:u1")
        assert seen(wire) == []


class TestStore:
    async def test_attaches_a_job_that_another_tracker_made(self, server, clock):
        store = MemoryJobStore()
        web = Tracker(server, store=store, clock=clock, otel=None)
        worker = Tracker(server, store=store, clock=clock, otel=None)
        made = await web.start("export", id="e1", rooms="user:u1")
        _, wire, _ = await connect(server, "u1", room="user:u1")
        seen(wire)
        job = await worker.attach("e1")
        await job.running()
        assert states(wire) == ["running"]
        assert job.resource["attributes"]["queuedAt"] == made.resource["attributes"]["queuedAt"]
        assert await worker.attach("none") is None

    async def test_takes_a_store_with_coroutine_methods(self, server, clock):
        class Slow(MemoryJobStore):
            async def save(self, job, rooms, expires_at):
                super().save(job, rooms, expires_at)

            async def load(self, id):
                return super().load(id)

            async def list(self, room, now):
                return super().list(room, now)

        tracker = Tracker(server, store=Slow(), clock=clock, otel=None)
        await tracker.start("export", id="e1", rooms="user:u1")
        assert (await tracker.attach("e1")).id == "e1"
        _, wire, _ = await connect(server, "u1", room="user:u1")
        assert states(wire) == ["queued"]

    def test_gives_copies(self):
        store = MemoryJobStore()
        job = {"type": "job", "id": "a", "attributes": {"log": []}}
        store.save(job, ["r"], None)
        job["attributes"]["log"].append("x")
        assert store.load("a") == ({"type": "job", "id": "a", "attributes": {"log": []}}, ["r"])
        store.list("r", 0)[0]["attributes"]["log"].append("y")
        assert store.list("r", 0)[0]["attributes"]["log"] == []


class Span:
    def __init__(self, record, name, context, attributes):
        self.record = record
        record.append(("span", name, context, dict(attributes)))

    def set_attribute(self, key, value):
        self.record.append(("attribute", key, value))


class Otel:
    """The part of the OpenTelemetry API that the tracker uses."""

    def __init__(self, traceparent=None):
        self.record = []
        self.trace = self
        self.propagate = self
        self.traceparent = traceparent

    def inject(self, carrier):
        if self.traceparent:
            carrier["traceparent"] = self.traceparent

    def extract(self, carrier):
        return ("context", carrier["traceparent"])

    def get_tracer(self, name):
        self.record.append(("tracer", name))
        return self

    @contextlib.contextmanager
    def start_as_current_span(self, name, context=None, attributes=None):
        yield Span(self.record, name, context, attributes)


class TestOpenTelemetry:
    async def test_keeps_the_trace_that_made_the_job(self, server, clock):
        tracker = Tracker(server, clock=clock, otel=Otel("00-abc-def-01"))
        job = await tracker.start("export")
        assert job.resource["attributes"]["traceparent"] == "00-abc-def-01"
        given = await tracker.start("export", traceparent="00-111-222-01")
        assert given.resource["attributes"]["traceparent"] == "00-111-222-01"

    async def test_runs_the_work_in_a_span_of_that_trace(self, server, clock):
        otel = Otel("00-abc-def-01")
        tracker = Tracker(server, clock=clock, id=lambda: "j1", otel=otel)
        await tracker.run(lambda job: None, "export")
        assert otel.record == [
            ("tracer", "dovetail"),
            (
                "span",
                "job export",
                ("context", "00-abc-def-01"),
                {"dovetail.job.id": "j1", "dovetail.job.name": "export"},
            ),
            ("attribute", "dovetail.job.state", "succeeded"),
        ]

    async def test_sets_the_state_of_a_failed_job_on_the_span(self, server, clock):
        otel = Otel()
        tracker = Tracker(server, clock=clock, otel=otel)

        def work(job):
            raise RuntimeError("no disk")

        with pytest.raises(RuntimeError):
            await tracker.run(work, "export")
        assert otel.record[1][2] is None
        assert otel.record[-1] == ("attribute", "dovetail.job.state", "failed")

    async def test_works_with_no_opentelemetry(self, server, clock):
        tracker = Tracker(server, clock=clock)
        assert await tracker.run(lambda job: 1, "export") == 1
