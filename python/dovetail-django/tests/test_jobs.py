import pytest
from asgiref.sync import sync_to_async
from django.core.cache import caches
from django.core.exceptions import ImproperlyConfigured
from dovetail_sync.jobs import MemoryJobStore

import dovetail_django
from dovetail_django import jobs
from tests.conftest import connect


@sync_to_async
def run(work):
    return work()


@pytest.fixture(autouse=True)
def signed_in(configure):
    configure(AUTHENTICATE=lambda token: {"id": token}, AUTHORIZE=lambda *args: True)


async def member(room):
    return (await connect(dovetail_django.server(), token="u1", room=room))[1]


def seen(wire):
    found = [
        op["document"]["data"] for frame in wire.frames if frame["type"] == "feed" for op in frame["ops"]
    ]
    wire.frames.clear()
    return found


def states(wire):
    return [job["attributes"]["state"] for job in seen(wire)]


class TestTracker:
    async def test_has_one_tracker_for_the_process_with_the_jobs_in_the_cache(self):
        assert jobs.tracker() is jobs.tracker()
        job = await jobs.astart("export", rooms="user:u1")
        assert (await jobs.CacheJobStore().load(job.id))[1] == ["user:u1"]
        dovetail_django.reset()
        assert (await jobs.aattach(job.id)).resource == job.resource

    async def test_takes_its_options_from_the_settings(self, configure):
        store = MemoryJobStore()
        configure(JOBS={"STORE": store, "LOG_LINES": 1})
        job = await jobs.astart("export", id="e1")
        await job.log("one")
        await job.log("two")
        assert job.resource["attributes"]["log"] == ["two"]
        assert store.load("e1")[0]["id"] == "e1"

    async def test_refuses_an_unknown_setting(self, configure):
        configure(JOB={})
        with pytest.raises(ImproperlyConfigured):
            jobs.tracker()


class TestAsync:
    async def test_runs_a_job(self):
        wire = await member("user:u1")

        async def work(job):
            await job.progress(1, 2)
            return {"rows": 2}

        assert await jobs.arun(work, "export", rooms="user:u1") == {"rows": 2}
        assert states(wire) == ["queued", "running", "succeeded"]

    async def test_gives_the_job_to_a_member_that_joins_later(self):
        await jobs.astart("export", rooms="user:u1")
        assert states(await member("user:u1")) == ["queued"]
        assert states(await member("exports")) == []


class TestSync:
    async def test_starts_and_changes_a_job_with_no_await(self):
        wire = await member("user:u1")

        def work():
            job = jobs.start("export", rooms="user:u1", total=2)
            job.running("Reading")
            job.progress(1, 2)
            job.log("a line")
            job.succeed({"rows": 2})
            return job

        job = await run(work)
        found = seen(wire)
        assert [j["attributes"]["state"] for j in found] == ["queued", "running", "succeeded"]
        assert found[-1]["attributes"]["log"] == ["a line"]
        assert job.resource["attributes"]["result"] == {"rows": 2}
        assert job.id == found[0]["id"]

    async def test_runs_work_and_fails_the_job_with_its_error(self):
        wire = await member("user:u1")

        def bad(job):
            job.progress(0.5)
            raise RuntimeError("no disk")

        assert await run(lambda: jobs.run(lambda job: job.id, "sum", id="s1", rooms="user:u1")) == "s1"
        with pytest.raises(RuntimeError, match="no disk"):
            await run(lambda: jobs.run(bad, "export", rooms="user:u1"))
        last = seen(wire)[-1]["attributes"]
        assert (last["state"], last["error"], last["progress"]) == ("failed", "no disk", 0.5)

    async def test_attaches_a_job_and_can_fail_or_cancel_it(self):
        made = await jobs.astart("export", id="e1", rooms="user:u1")
        wire = await member("user:u1")
        seen(wire)
        await run(lambda: jobs.attach("e1").cancel())
        assert states(wire) == ["cancelled"]
        assert await run(lambda: jobs.attach("none")) is None
        assert made.id == "e1"
        other = await run(lambda: jobs.start("export"))
        await run(lambda: other.fail("stopped"))
        assert other.resource["attributes"]["error"] == "stopped"

    async def test_refuses_the_sync_functions_in_async_code(self):
        with pytest.raises(RuntimeError, match="is for sync code"):
            jobs.start("export")


class TestTracked:
    async def test_makes_each_call_of_a_function_a_job(self):
        @jobs.tracked(rooms=lambda user, rows: f"user:{user}", attributes={"queue": "low"})
        def export(user, rows):
            for row in range(rows):
                jobs.current().progress(row + 1, rows)
            return {"rows": rows}

        wire = await member("user:u1")
        assert await run(lambda: export("u1", 2)) == {"rows": 2}
        found = seen(wire)
        last = found[-1]["attributes"]
        assert [j["attributes"]["state"] for j in found][:2] == ["queued", "running"]
        assert (last["name"], last["queue"], last["state"], last["result"]) == (
            "export",
            "low",
            "succeeded",
            {"rows": 2},
        )
        assert jobs.current() is None

    async def test_continues_the_job_that_the_caller_made(self):
        @jobs.tracked(name="nightly", id=lambda job_id: job_id, result=False)
        def report(job_id):
            return "a secret"

        await jobs.astart("nightly", id="n1", rooms="ops")
        wire = await member("ops")
        seen(wire)
        assert await run(lambda: report("n1")) == "a secret"
        found = seen(wire)
        assert [j["attributes"]["state"] for j in found] == ["running", "succeeded"]
        assert found[-1]["attributes"]["result"] is None
        await run(lambda: report("n2"))
        assert jobs.tracker().get("n2")["attributes"]["state"] == "succeeded"

    async def test_fails_the_job_of_a_function_that_raises(self):
        @jobs.tracked
        def bad():
            raise ValueError("no rows")

        with pytest.raises(ValueError, match="no rows"):
            await run(bad)
        (job,) = [j for j in jobs.tracker()._known.values()]
        assert (job["attributes"]["name"], job["attributes"]["error"]) == ("bad", "no rows")

    async def test_tracks_a_coroutine_function(self):
        @jobs.tracked(rooms="user:u1")
        async def export(rows):
            await jobs.current().progress(1, rows)
            return rows

        wire = await member("user:u1")
        assert await export(2) == 2
        assert states(wire) == ["queued", "running", "succeeded"]
        assert jobs.current() is None


class TestCacheJobStore:
    async def test_lists_the_jobs_of_a_room_and_drops_the_expired_ones(self):
        store = jobs.CacheJobStore(caches["default"])

        def job(id, state="queued"):
            return {"type": "job", "id": id, "attributes": {"state": state}}

        await store.save(job("a"), ["r1"], None)
        await store.save(job("b"), ["r1", "r2"], None)
        await store.save(job("a", "running"), ["r1"], None)
        assert [(j["id"], j["attributes"]["state"]) for j in await store.list("r1", 100)] == [
            ("a", "running"),
            ("b", "queued"),
        ]
        assert [j["id"] for j in await store.list("r2", 100)] == ["b"]
        assert await store.list("r3", 100) == []
        await store.save(job("a", "succeeded"), ["r1"], 160)
        assert len(await store.list("r1", 159)) == 2
        assert [j["id"] for j in await store.list("r1", 161)] == ["b"]
        assert await store.load("a") is None
        assert await store.load("b") == (job("b"), ["r1", "r2"])
