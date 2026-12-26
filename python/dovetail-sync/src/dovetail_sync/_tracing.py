"""The traces of the modules, with the OpenTelemetry API when the app has it. Internal."""

from __future__ import annotations

import contextlib
import types
from collections.abc import Iterator
from typing import Any


def _opentelemetry() -> Any:
    try:
        from opentelemetry import propagate, trace
    except ImportError:
        return None
    return types.SimpleNamespace(propagate=propagate, trace=trace)


class Tracing:
    """The spans and the trace of a module.

    ``otel`` is the option of the module: ``"default"`` for the ``opentelemetry`` package, an
    object with ``trace`` and ``propagate``, or None for no traces.
    """

    def __init__(self, otel: Any) -> None:
        self.otel = _opentelemetry() if otel == "default" else otel

    def active(self) -> str | None:
        """The ``traceparent`` of the span that is open now, or None."""
        if not self.otel:
            return None
        carrier: dict[str, str] = {}
        self.otel.propagate.inject(carrier)
        return carrier.get("traceparent")

    def parent(self, traceparent: str | None) -> dict[str, Any]:
        """The option of ``span`` that continues the trace of ``traceparent``."""
        if not self.otel:
            return {}
        given = {"traceparent": traceparent}
        return {"context": self.otel.propagate.extract(given) if traceparent else None}

    @contextlib.contextmanager
    def span(self, name: str, attributes: dict[str, Any], **options: Any) -> Iterator[Any]:
        """Opens a span for the block, and gives it. It gives None with no OpenTelemetry.

        The span records an error that goes through it, and sets its status.
        """
        if not self.otel:
            yield None
            return
        tracer = self.otel.trace.get_tracer("dovetail")
        with tracer.start_as_current_span(name, attributes=attributes, **options) as span:
            yield span

    @contextlib.contextmanager
    def outcome_span(self, name: str, attributes: dict[str, Any], outcome: str) -> Iterator[Any]:
        """``span``, but the block gets a function that sets the attribute ``outcome``."""
        with self.span(name, attributes) as span:
            yield lambda value: None if span is None else span.set_attribute(outcome, value)
