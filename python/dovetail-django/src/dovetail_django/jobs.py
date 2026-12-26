"""Live job status for Django: the members of a room see how far a long piece of work is.

::

    from dovetail_django import jobs

    @shared_task
    @jobs.tracked(rooms=lambda user_id: f"user:{user_id}")
    def export(user_id):
        for index, row in enumerate(rows):
            write(row)
            jobs.current().progress(index + 1, len(rows))
        return {"url": url}

The jobs are in a Django cache, so a worker and a web process see the same jobs. A job is a
``job`` resource in the store feed, so it works on each transport. A worker process sends to the
web processes through the channel layer (``DOVETAIL["CHANNEL_LAYER"]``).

The functions of this module are for sync code (a view, a Celery task, a command). Each has a
twin for async code: ``astart``, ``arun``, ``aattach``.
"""

from __future__ import annotations

import contextvars
import functools
import inspect
from collections.abc import Callable
from typing import Any

from dovetail_sync.jobs import FINISHED, STATES, TYPE, Job, Tracker, room

from . import state
from ._cache import RoomResources

__all__ = [
    "FINISHED",
    "STATES",
    "TYPE",
    "CacheJobStore",
    "SyncJob",
    "aattach",
    "arun",
    "astart",
    "attach",
    "current",
    "room",
    "run",
    "start",
    "tracked",
    "tracker",
]

_current: contextvars.ContextVar[Any] = contextvars.ContextVar("dovetail_job", default=None)


class CacheJobStore(RoomResources):
    """The jobs in a Django cache, so each process sees the same jobs.

    The list of the jobs of a room is one cache entry, and the store reads and writes it in two
    steps. Two jobs that start in the same room at the same instant can lose one of them from
    the list. That job is then absent for a member that joins later, until its next change.

    ``expires_in``: the seconds that a job with no end stays in the cache.
    """

    entry = "job"
    one_prefix = "dovetail:job:"
    room_prefix = "dovetail:jobs:"

    def __init__(self, cache: Any = None, *, expires_in: int = 86_400) -> None:
        super().__init__(cache, expires_in)

    async def save(self, job: dict[str, Any], rooms: list[str], expires_at: float | None) -> None:
        await super().save(job, rooms, expires_at)


def tracker() -> Tracker:
    """The job tracker of this process (``dovetail_sync.jobs.Tracker``).

    ``DOVETAIL["JOBS"]`` has its options: ``store`` (an object, a class or a dotted path;
    default: ``CacheJobStore``), ``keep``, ``throttle`` and ``log_lines``.
    """
    built = state.built()
    if "jobs" not in built:
        from .conf import _module

        arguments, given = _module("JOBS", CacheJobStore)
        built["jobs"] = Tracker(state.module_server(), **arguments, **given)
    return built["jobs"]


class SyncJob:
    """A job for sync code: the methods of ``dovetail_sync.jobs.Job``, with no ``await``."""

    def __init__(self, job: Job) -> None:
        #: The async job.
        self.job = job
        self.id = job.id

    @property
    def resource(self) -> dict[str, Any]:
        """The job as it is now."""
        return self.job.resource

    def running(self, message: str | None = None) -> None:
        _wait("SyncJob.running", self.job.running, message)

    def progress(self, done: float, total: float | None = None, message: str | None = None) -> None:
        _wait("SyncJob.progress", self.job.progress, done, total, message)

    def log(self, line: Any) -> None:
        _wait("SyncJob.log", self.job.log, line)

    def succeed(self, result: Any = None) -> None:
        _wait("SyncJob.succeed", self.job.succeed, result)

    def fail(self, error: Any) -> None:
        _wait("SyncJob.fail", self.job.fail, error)

    def cancel(self) -> None:
        _wait("SyncJob.cancel", self.job.cancel)


def _wait(name: str, function: Any, *args: Any, **kwargs: Any) -> Any:
    refusal = f"dovetail_django.jobs.{name} is for sync code. Use the async functions in async code."
    return state.wait(refusal, function, *args, **kwargs)


def start(name: str, **init: Any) -> SyncJob:
    """Makes a queued job and publishes it. The options are those of ``Tracker.start``."""
    return SyncJob(_wait("start", tracker().start, name, **init))


def attach(id: Any) -> SyncJob | None:
    """The job with this id, as one that another process made. None when there is none."""
    job = _wait("attach", tracker().attach, id)
    return SyncJob(job) if job else None


def run(work: Callable[[SyncJob], Any], name: str, **init: Any) -> Any:
    """Runs ``work(job)`` as a job: running, then succeeded with its result, or failed."""
    return _perform(start(name, **init), work, keep=True)


async def astart(name: str, **init: Any) -> Job:
    """``start`` for async code."""
    return await tracker().start(name, **init)


async def aattach(id: Any) -> Job | None:
    """``attach`` for async code."""
    return await tracker().attach(id)


async def arun(work: Callable[[Job], Any], name: str, **init: Any) -> Any:
    """``run`` for async code. The work can be a coroutine function."""
    return await tracker().run(work, name, **init)


def current() -> Any:
    """The job of the ``tracked`` function that runs now. None out of one."""
    return _current.get()


# skillsaw-exempt CQ-PARAM: a public decorator, and each parameter is a keyword option of the jobs
def tracked(
    function: Any = None,
    *,
    name: str | None = None,
    rooms: Any = None,
    id: Any = None,
    result: bool = True,
    attributes: Any = None,
) -> Any:
    """Makes each call of a function a job. In the function, ``jobs.current()`` is the job.

    ``rooms``, ``id`` and ``attributes`` are values, or functions that get the arguments of the
    call. ``name``: the kind of work (default: the name of the function). When a job with the
    ``id`` is there (the code that put the task in the queue called ``jobs.start(id=...)``), the
    call continues that job. ``result=False`` keeps the value of the function off the job,
    because each member of the room reads the result.

    A coroutine function gets an async job (``await jobs.current().progress(...)``).
    """

    def decorate(function: Any) -> Any:
        label = name or function.__name__

        def init(args: Any, kwargs: Any) -> dict[str, Any]:
            given = {"id": id, "rooms": rooms, "attributes": attributes}
            return {key: value(*args, **kwargs) if callable(value) else value for key, value in given.items()}

        if inspect.iscoroutinefunction(function):

            @functools.wraps(function)
            async def async_wrapper(*args: Any, **kwargs: Any) -> Any:
                options = init(args, kwargs)
                found = await aattach(options["id"]) if options["id"] is not None else None
                job = found or await astart(label, **options)
                value = None

                async def work(job: Job) -> Any:
                    nonlocal value
                    token = _current.set(job)
                    try:
                        value = await function(*args, **kwargs)
                    finally:
                        _current.reset(token)
                    return value if result else None

                await tracker().perform(job, work)
                return value

            return async_wrapper

        @functools.wraps(function)
        def wrapper(*args: Any, **kwargs: Any) -> Any:
            options = init(args, kwargs)
            found = attach(options["id"]) if options["id"] is not None else None
            job = found or start(label, **options)
            return _perform(job, lambda _job: function(*args, **kwargs), keep=result)

        return wrapper

    return decorate(function) if function is not None else decorate


def _perform(job: SyncJob, call: Callable[[SyncJob], Any], *, keep: bool) -> Any:
    with tracker().span(job.job):
        job.running()
        token = _current.set(job)
        try:
            value = call(job)
        except Exception as error:
            job.fail(error)
            raise
        finally:
            _current.reset(token)
        job.succeed(value if keep else None)
        return value
