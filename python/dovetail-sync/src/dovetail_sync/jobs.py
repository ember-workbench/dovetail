"""Live job status: a server tells the members of a room how far a long piece of work is.

A job is a ``job`` resource in the store feed, so it needs no new message and works on each
transport::

    jobs = Tracker(server)

    async def export(job):
        for index, row in enumerate(rows):
            write(row)
            await job.progress(index + 1, len(rows))
        return {"url": url}

    await jobs.run(export, "export", rooms=f"user:{user.id}")
"""

from __future__ import annotations

import asyncio
import contextlib
import copy
import datetime
import json
import math
import time
import types
import uuid
from collections.abc import Callable, Iterable, Iterator
from typing import Any

from .server import call

TYPE = "job"
STATES = ("queued", "running", "succeeded", "failed", "cancelled")
FINISHED = ("succeeded", "failed", "cancelled")

#: The attributes of the contract. More attributes of a job cannot have these names.
_CONTRACT = (
    "name",
    "state",
    "progress",
    "done",
    "total",
    "message",
    "log",
    "queuedAt",
    "startedAt",
    "finishedAt",
    "error",
    "result",
    "traceparent",
)


def room(id: Any) -> str:
    """The default room of a job: only the status of this job goes there."""
    if not str(id or ""):
        raise ValueError("dovetail: jobs.room needs a job id")
    return f"job:{id}"


class MemoryJobStore:
    """The jobs in the memory of one process. For one process, and for tests.

    A store has ``save(job, rooms, expires_at)``, ``load(id)`` (gives ``(job, rooms)`` or None)
    and ``list(room, now)`` (the jobs of a room that are not expired, the oldest first). The
    methods can be coroutine functions. The times are seconds, as ``time.time()`` gives them.
    """

    def __init__(self) -> None:
        self._jobs: dict[str, tuple[dict[str, Any], list[str], float | None]] = {}

    def save(self, job: dict[str, Any], rooms: list[str], expires_at: float | None) -> None:
        self._jobs[job["id"]] = (copy.deepcopy(job), list(rooms), expires_at)

    def load(self, id: str) -> tuple[dict[str, Any], list[str]] | None:
        entry = self._jobs.get(id)
        return (copy.deepcopy(entry[0]), list(entry[1])) if entry else None

    def list(self, room: str, now: float) -> list[dict[str, Any]]:
        for id in [id for id, entry in self._jobs.items() if entry[2] is not None and entry[2] <= now]:
            del self._jobs[id]
        return [copy.deepcopy(job) for job, rooms, _ in self._jobs.values() if room in rooms]


class Job:
    """One job. Each method that changes the job publishes it."""

    def __init__(self, tracker: Tracker, resource: dict[str, Any], rooms: list[str]) -> None:
        self._tracker = tracker
        self._rooms = rooms
        self._sent_at: float | None = None
        self._lock = asyncio.Lock()
        #: The job as it is now.
        self.resource = resource
        self.id: str = resource["id"]

    async def running(self, message: str | None = None) -> None:
        """The job starts."""

        def change(a: dict[str, Any]) -> None:
            self._start(a)
            if message is not None:
                a["message"] = message

        await self._change(change, now=True)

    async def progress(self, done: float, total: float | None = None, message: str | None = None) -> None:
        """``progress(0.5)``: the part that is done. ``progress(5, 20)``: the units that are done."""

        def change(a: dict[str, Any]) -> None:
            self._start(a)
            if total is None:
                a["progress"] = _clamp(done)
            else:
                a["done"] = done
                a["total"] = total
                a["progress"] = _clamp(done / total if total > 0 else 0)
            if message is not None:
                a["message"] = message

        await self._change(change, now=self.resource["attributes"]["state"] == "queued")

    async def log(self, line: Any) -> None:
        """Adds a line to the log."""

        def change(a: dict[str, Any]) -> None:
            a["log"] = [*a["log"], str(line)][-self._tracker.log_lines :]

        await self._change(change, now=False)

    async def succeed(self, result: Any = None) -> None:
        def change(a: dict[str, Any]) -> None:
            a["progress"] = 1
            if a["total"] is not None:
                a["done"] = a["total"]
            a["result"] = _json(result)
            self._finish(a, "succeeded")

        await self._change(change, now=True)

    async def fail(self, error: Any) -> None:
        def change(a: dict[str, Any]) -> None:
            # The message only: a traceback can show paths and data of the server.
            a["error"] = str(error)
            self._finish(a, "failed")

        await self._change(change, now=True)

    async def cancel(self) -> None:
        await self._change(lambda a: self._finish(a, "cancelled"), now=True)

    async def _change(self, change: Callable[[dict[str, Any]], None], *, now: bool) -> None:
        async with self._lock:
            attributes = self.resource["attributes"]
            if attributes["state"] in FINISHED:
                return
            change(attributes)
            # Progress and log lines: at most one publish in each interval. The next change
            # carries the newest state.
            time = self._tracker.time()
            if not now and self._sent_at is not None and time - self._sent_at < self._tracker.throttle:
                return
            self._sent_at = time
            await self._tracker.publish(self.resource, self._rooms)

    def _start(self, attributes: dict[str, Any]) -> None:
        attributes["state"] = "running"
        attributes["startedAt"] = attributes["startedAt"] or self._tracker.timestamp()

    def _finish(self, attributes: dict[str, Any], state: str) -> None:
        attributes["state"] = state
        attributes["finishedAt"] = self._tracker.timestamp()


class Tracker:
    """Tracks jobs on a Dovetail server.

    ``log_lines``: the log lines that a job keeps. ``throttle``: the shortest time in seconds
    between two publishes of progress or log lines of one job. ``keep``: the seconds that a
    finished job stays for a member that joins later. ``store``: with more than one process, a
    store that the processes share. ``otel``: the OpenTelemetry API, an object with ``trace``
    and ``propagate`` (default: the ``opentelemetry`` package, when the app has it; None for no
    traces).
    """

    def __init__(
        self,
        server: Any,
        *,
        log_lines: int = 50,
        throttle: float = 0.1,
        keep: float = 300,
        store: Any = None,
        clock: Callable[[], float] = time.time,
        id: Callable[[], Any] | None = None,
        otel: Any = "default",
    ) -> None:
        self._server = server
        self.log_lines = log_lines
        self.throttle = throttle
        self._keep = keep
        self._store = store or MemoryJobStore()
        self._clock = clock
        self._make_id = id or (lambda: str(uuid.uuid4()))
        self._otel = _opentelemetry() if otel == "default" else otel
        self._known: dict[str, dict[str, Any]] = {}
        self._stop = server.snapshot(self._snapshot)

    async def start(
        self,
        name: str,
        *,
        id: Any = None,
        rooms: str | Iterable[str] | None = None,
        total: float | None = None,
        message: str | None = None,
        traceparent: str | None = None,
        attributes: dict[str, Any] | None = None,
    ) -> Job:
        """Makes a queued job and publishes it."""
        id = str(self._make_id() if id is None else id)
        if rooms is None:
            names = [room(id)]
        else:
            names = [rooms] if isinstance(rooms, str) else [str(name) for name in rooms]
        more = {key: value for key, value in (attributes or {}).items() if key not in _CONTRACT}
        resource = {
            "type": TYPE,
            "id": id,
            "attributes": {
                **more,
                "name": str(name),
                "state": "queued",
                "progress": None if total is None else 0,
                "done": None if total is None else 0,
                "total": total,
                "message": message,
                "log": [],
                "queuedAt": self.timestamp(),
                "startedAt": None,
                "finishedAt": None,
                "error": None,
                "result": None,
                "traceparent": traceparent or self._active_trace(),
            },
        }
        self._known[id] = resource
        await self.publish(resource, names)
        return Job(self, resource, names)

    async def run(self, work: Callable[[Job], Any], name: str, **init: Any) -> Any:
        """Runs ``work(job)`` as a job: running, then succeeded with its result, or failed.

        The work can be a coroutine function. It raises the error of the work again.
        """
        return await self.perform(await self.start(name, **init), work)

    async def perform(self, job: Job, work: Callable[[Job], Any]) -> Any:
        """``run`` for a job that is made: one from ``start`` or from ``attach``."""
        with self.span(job):
            await job.running()
            try:
                result = await call(work, job)
            except Exception as error:
                await job.fail(error)
                raise
            await job.succeed(result)
            return result

    @contextlib.contextmanager
    def span(self, job: Job) -> Iterator[None]:
        """A span for the work of a job, in the trace that made the job. With no OpenTelemetry,
        it does nothing. ``perform`` uses it."""
        attributes = job.resource["attributes"]
        if not self._otel:
            yield
            return
        traceparent = attributes["traceparent"]
        context = self._otel.propagate.extract({"traceparent": traceparent}) if traceparent else None
        tracer = self._otel.trace.get_tracer("dovetail")
        span_attributes = {"dovetail.job.id": job.id, "dovetail.job.name": attributes["name"]}
        # The span records an error that goes through it, and sets its status.
        with tracer.start_as_current_span(
            f"job {attributes['name']}", context=context, attributes=span_attributes
        ) as span:
            try:
                yield
            finally:
                span.set_attribute("dovetail.job.state", attributes["state"])

    async def attach(self, id: Any) -> Job | None:
        """The handle of a job in the store, as one that another process made."""
        found = await call(self._store.load, str(id))
        if not found:
            return None
        resource, rooms = found
        self._known[resource["id"]] = resource
        return Job(self, resource, list(rooms))

    def get(self, id: Any) -> dict[str, Any] | None:
        """A job that this tracker made or attached."""
        return self._known.get(str(id))

    def stop(self) -> None:
        """Removes the snapshot provider."""
        self._stop()

    def time(self) -> float:
        return self._clock()

    def timestamp(self) -> str:
        at = datetime.datetime.fromtimestamp(self._clock(), datetime.UTC)
        return at.isoformat(timespec="milliseconds").replace("+00:00", "Z")

    async def publish(self, resource: dict[str, Any], rooms: list[str]) -> None:
        finished = resource["attributes"]["state"] in FINISHED
        await call(self._store.save, resource, rooms, self._clock() + self._keep if finished else None)
        # A copy, because the feed log of the server keeps the document.
        for name in rooms:
            await self._server.publish(name, {"data": copy.deepcopy(resource)})

    async def _snapshot(self, name: str, user: Any) -> list[dict[str, Any]]:
        return [{"data": job} for job in await call(self._store.list, name, self._clock())]

    def _active_trace(self) -> str | None:
        if not self._otel:
            return None
        carrier: dict[str, str] = {}
        self._otel.propagate.inject(carrier)
        return carrier.get("traceparent")


def _opentelemetry() -> Any:
    try:
        from opentelemetry import propagate, trace
    except ImportError:
        return None
    return types.SimpleNamespace(trace=trace, propagate=propagate)


def _clamp(part: float) -> float:
    part = float(part)
    if math.isnan(part):
        return 0
    part = min(max(part, 0.0), 1.0)
    return int(part) if part == int(part) else part


def _json(value: Any) -> Any:
    """The value, when it is plain JSON. If not, None."""
    try:
        return json.loads(json.dumps(value, allow_nan=False))
    except (TypeError, ValueError):
        return None
