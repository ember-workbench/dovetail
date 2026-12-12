"""The wire protocol (docs/protocol.md), as @dovetail-ts/protocol has it.

`parse` is the trust boundary: the server calls it on each frame before it uses the frame.
"""

from __future__ import annotations

import json
import math
import re
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from types import MappingProxyType
from typing import Any, Literal, NoReturn

__all__ = [
    "CLIENT_TYPES",
    "DEFAULT_LIMITS",
    "ERROR_CODES",
    "NOTIFICATION_TYPE",
    "SERVER_TYPES",
    "SUPPORTED_VERSIONS",
    "USER_ROOM_PREFIX",
    "Result",
    "encode",
    "is_date_time",
    "is_user_room",
    "negotiate_version",
    "parse",
    "user_room",
]

ERROR_CODES: tuple[str, ...] = (
    "invalid-message",
    "too-large",
    "unsupported-version",
    "unauthorized",
    "forbidden",
    "not-joined",
    "rate-limited",
    "internal",
)
CLIENT_TYPES: tuple[str, ...] = (
    "hello",
    "join",
    "leave",
    "write",
    "ping",
    "doc-update",
    "doc-sync",
    "awareness",
)
SERVER_TYPES: tuple[str, ...] = (
    "welcome",
    "ack",
    "reject",
    "error",
    "feed",
    "pong",
    "doc-update",
    "doc-sync",
    "awareness",
)
SUPPORTED_VERSIONS: tuple[int, ...] = (1,)
NOTIFICATION_TYPE = "notification"
DEFAULT_LIMITS: Mapping[str, int] = MappingProxyType(
    {"max_message_bytes": 1024 * 1024, "max_name_length": 256, "max_ops": 1000, "max_depth": 32}
)
USER_ROOM_PREFIX = "user:"

# The nesting that the text can have above `max_depth`: the fields that `_json` checks are at
# most 7 levels below the root (feed, ops, op, document, included, resource, relationships).
WRAPPER_DEPTH = 8

_BASE64_BODY = re.compile(r"[A-Za-z0-9+/]*")
_DATE_TIME = re.compile(
    r"\d{4}-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))",
    re.ASCII,
)
# The range of each field of _DATE_TIME, as `Date.parse` of JavaScript checks it.
_DATE_TIME_RANGES = ((1, 12), (1, 31), (0, 24), (0, 59), (0, 59), (0, 23), (0, 59))
# A string (also one with no end) or one bracket, for the depth scan of a text.
_DEPTH_TOKEN = re.compile(r'"[^"\\]*(?:\\.[^"\\]*)*"?|[\[\]{}]', re.DOTALL)
# A JSON escape is the only way to put a lone surrogate into a str that json.loads gives.
_SURROGATE = re.compile("[\ud800-\udfff]")

Side = Literal["client", "server"]


@dataclass(frozen=True)
class Result:
    """The result of `parse`: a message, or an error with `code`, `path` and `message`."""

    message: dict[str, Any] | None
    error: dict[str, str] | None

    @property
    def ok(self) -> bool:
        return self.error is None


class _Failure(Exception):
    """A check that failed."""

    def __init__(self, path: str, message: str, code: str = "invalid-message") -> None:
        super().__init__(message)
        self.path = path
        self.code = code


def parse(
    input: str | bytes | dict[str, Any],
    *,
    from_: Side | None = None,
    limits: Mapping[str, int] | None = None,
) -> Result:
    """Checks that `input` (a frame as text or bytes, or a parsed dict) is a valid message.

    It never raises. `from_` is the side that sent it: "client", "server", or None for both.
    """
    checker = _Checker({**DEFAULT_LIMITS, **(limits or {})})
    try:
        value: Any = checker.json_text(input) if isinstance(input, (str, bytes, bytearray)) else input
        message = checker.object(value, "")
        if from_ == "client":
            types = CLIENT_TYPES
        elif from_ == "server":
            types = SERVER_TYPES
        else:
            types = CLIENT_TYPES + SERVER_TYPES
        kind = message.get("type")
        if kind not in types:
            checker.fail("type", f"is not a {from_ or 'known'} message type")
        _BODIES[kind](checker, message)
        return Result(message, None)
    except _Failure as failure:
        where = failure.path or "the message"
        return Result(None, {"code": failure.code, "path": failure.path, "message": f"{where} {failure}"})
    except RecursionError:
        # A value that Python cannot walk is deeper than each limit.
        message_text = f"the message is nested deeper than {checker.limits['max_depth']}"
        return Result(None, {"code": "too-large", "path": "", "message": message_text})
    except Exception:
        # `parse` never raises: an input that a check did not expect is not a valid message.
        return Result(None, {"code": "invalid-message", "path": "", "message": "the message is not valid"})


def is_date_time(text: object) -> bool:
    """True when the text is an ISO 8601 date-time with each field in range."""
    if not isinstance(text, str):
        return False
    match = _DATE_TIME.fullmatch(text)
    if match is None:
        return False
    for value, (low, high) in zip(match.groups(), _DATE_TIME_RANGES, strict=True):
        if value is not None and not low <= int(value) <= high:
            return False
    return True


def encode(message: Any) -> str:
    """The message as compact JSON text, with UTF-8 characters and no escapes for them."""
    text = json.dumps(message, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
    if _SURROGATE.search(text) is None:
        return text
    # A lone surrogate (for example in a key) is not UTF-8. JSON.stringify of JavaScript sends
    # it as an escape, and so does this.
    return json.dumps(message, separators=(",", ":"), ensure_ascii=True, allow_nan=False)


def negotiate_version(
    client_versions: Iterable[Any] | None, server_versions: Iterable[int] = SUPPORTED_VERSIONS
) -> int | None:
    """The highest version in both lists, or None."""
    known = set(server_versions)
    common = [v for v in (client_versions or []) if _is_integer(v) and v in known]
    return max(common) if common else None


def user_room(user_id: str) -> str:
    """The per-user room of the user. The server sends the notifications of the user to it."""
    if user_id is None or str(user_id) == "":
        raise ValueError("user_room needs a user id")
    return f"{USER_ROOM_PREFIX}{user_id}"


def is_user_room(room: str) -> bool:
    """True when the room is a per-user room."""
    return room.startswith(USER_ROOM_PREFIX) and len(room) > len(USER_ROOM_PREFIX)


def _is_integer(value: object) -> bool:
    # A bool is an int in Python, but not in JSON.
    return isinstance(value, int) and not isinstance(value, bool)


def _refuse_constant(name: str) -> NoReturn:
    # NaN, Infinity and -Infinity are not JSON. JSON.parse of JavaScript refuses them too.
    raise _Failure("", "is not JSON")


def _join(path: str, key: str | int) -> str:
    if isinstance(key, int):
        return f"{path}[{key}]"
    return f"{path}.{key}" if path else key


class _Checker:
    """The checks of one message, with the limits and the path of each field."""

    def __init__(self, limits: Mapping[str, int]) -> None:
        self.limits = limits
        # True in a client write to a per-user room: a notification can be partial there.
        self.partial = False

    def fail(self, path: str, message: str, code: str = "invalid-message") -> NoReturn:
        raise _Failure(path, message, code)

    def json_text(self, text: str | bytes | bytearray) -> Any:
        maximum = self.limits["max_message_bytes"]
        raw = bytes(text) if isinstance(text, (bytes, bytearray)) else text.encode("utf-8", "surrogatepass")
        if len(raw) > maximum:
            self.fail("", f"is larger than {maximum} bytes", "too-large")
        try:
            decoded = raw.decode("utf-8")
        except UnicodeDecodeError:
            self.fail("", "is not valid UTF-8")
        self.depth(decoded)
        try:
            return json.loads(decoded, parse_constant=_refuse_constant)
        except RecursionError:
            self.fail("", f"is nested deeper than {self.limits['max_depth']}", "too-large")
        except ValueError:
            self.fail("", "is not JSON")

    def depth(self, text: str) -> None:
        """Checks the nesting of the text before json.loads, which has no limit of its own."""
        limit = self.limits["max_depth"] + WRAPPER_DEPTH
        level = 0
        for token in _DEPTH_TOKEN.finditer(text):
            bracket = token.group()
            if bracket in ("[", "{"):
                level += 1
                if level > limit:
                    self.fail("", f"is nested deeper than {self.limits['max_depth']}", "too-large")
            elif bracket in ("]", "}"):
                level -= 1

    def object(self, value: Any, path: str) -> dict[str, Any]:
        if not isinstance(value, dict):
            self.fail(path, "must be an object")
        return value

    def string(self, value: Any, path: str) -> str:
        if not isinstance(value, str):
            self.fail(path, "must be a string")
        try:
            value.encode("utf-8")
        except UnicodeEncodeError:
            self.fail(path, "must be valid UTF-8")
        return value

    def name(self, value: Any, path: str) -> str:
        """A name. Its length is in UTF-16 units, as the length of a JavaScript string."""
        text = self.string(value, path)
        if text == "":
            self.fail(path, "must not be empty")
        if len(text.encode("utf-16-le")) // 2 > self.limits["max_name_length"]:
            self.fail(path, f"is longer than {self.limits['max_name_length']}", "too-large")
        return text

    def optional_name(self, record: dict[str, Any], key: str, path: str) -> None:
        if key in record:
            self.name(record[key], _join(path, key))

    def base64(self, value: Any, path: str) -> None:
        text = self.string(value, path)
        body = text[:-2] if text.endswith("==") else text[:-1] if text.endswith("=") else text
        if len(text) % 4 != 0 or _BASE64_BODY.fullmatch(body) is None:
            self.fail(path, "must be base64")

    def integer(self, value: Any, path: str) -> int:
        if not _is_integer(value):
            self.fail(path, "must be an integer")
        return value

    def array(self, value: Any, path: str) -> list[Any]:
        if not isinstance(value, list):
            self.fail(path, "must be an array")
        return value

    def json(self, value: Any, path: str, depth: int = 0) -> None:
        """Any JSON value, within `max_depth`."""
        if isinstance(value, str):
            self.string(value, path)
        elif value is None or isinstance(value, (bool, int)):
            return
        elif isinstance(value, float):
            if not math.isfinite(value):
                self.fail(path, "must be a finite number")
        elif isinstance(value, (list, dict)):
            if depth >= self.limits["max_depth"]:
                self.fail(path, f"is nested deeper than {self.limits['max_depth']}", "too-large")
            if isinstance(value, list):
                for index, item in enumerate(value):
                    self.json(item, _join(path, index), depth + 1)
            else:
                for key, item in value.items():
                    self.json(item, _join(path, str(key)), depth + 1)
        else:
            self.fail(path, "must be a JSON value")

    def json_object(self, value: Any, path: str) -> None:
        self.object(value, path)
        self.json(value, path)

    def optional_json_object(self, record: dict[str, Any], key: str, path: str) -> None:
        if key in record:
            self.json_object(record[key], _join(path, key))

    def identifier(self, value: Any, path: str) -> None:
        ref = self.object(value, path)
        self.name(ref.get("type"), _join(path, "type"))
        self.name(ref.get("id"), _join(path, "id"))

    def resource(self, value: Any, path: str) -> None:
        resource = self.object(value, path)
        kind = self.name(resource.get("type"), _join(path, "type"))
        self.name(resource.get("id"), _join(path, "id"))
        self.optional_json_object(resource, "attributes", path)
        if "relationships" in resource:
            relationships = self.object(resource["relationships"], _join(path, "relationships"))
            for key, relationship in relationships.items():
                at = _join(_join(path, "relationships"), str(key))
                data = self.object(relationship, at).get("data")
                if isinstance(data, list):
                    for index, ref in enumerate(data):
                        self.identifier(ref, _join(_join(at, "data"), index))
                elif data is not None:
                    self.identifier(data, _join(at, "data"))
                self.json(relationship, at)
        self.optional_json_object(resource, "links", path)
        self.optional_json_object(resource, "meta", path)
        if kind == NOTIFICATION_TYPE:
            self.notification(resource, path)

    def notification(self, resource: dict[str, Any], path: str) -> None:
        """A partial notification (a client write to the per-user room) can leave out each field."""
        if self.partial and "attributes" not in resource:
            return
        attributes = self.object(resource.get("attributes"), f"{path}.attributes")
        if not (self.partial and "verb" not in attributes):
            self.name(attributes.get("verb"), f"{path}.attributes.verb")
        for key, nullable in (("createdAt", False), ("readAt", True), ("seenAt", True), ("archivedAt", True)):
            value = attributes.get(key)
            if self.partial and key not in attributes:
                continue
            if nullable and (value is None or (key == "archivedAt" and key not in attributes)):
                continue
            text = self.string(value, f"{path}.attributes.{key}")
            if not is_date_time(text):
                self.fail(f"{path}.attributes.{key}", "must be an ISO 8601 date-time")
        if self.partial and "relationships" not in resource:
            return
        relationships = self.object(resource.get("relationships"), f"{path}.relationships")
        for key in ("actor", "target"):
            relationship = self.object(relationships.get(key), f"{path}.relationships.{key}")
            self.identifier(relationship.get("data"), f"{path}.relationships.{key}.data")

    def document(self, value: Any, path: str) -> None:
        document = self.object(value, path)
        if "data" not in document:
            self.fail(_join(path, "data"), "is required")
        data = document["data"]
        if isinstance(data, list):
            for index, item in enumerate(data):
                self.resource(item, _join(_join(path, "data"), index))
        elif data is not None:
            self.resource(data, _join(path, "data"))
        if "included" in document:
            for index, item in enumerate(self.array(document["included"], _join(path, "included"))):
                self.resource(item, _join(_join(path, "included"), index))
        self.optional_json_object(document, "meta", path)

    def store_op(self, value: Any, path: str) -> None:
        op = self.object(value, path)
        if op.get("op") == "upsert":
            self.document(op.get("document"), _join(path, "document"))
        elif op.get("op") == "delete":
            self.identifier(op.get("ref"), _join(path, "ref"))
        else:
            self.fail(_join(path, "op"), "must be 'upsert' or 'delete'")

    def api_error(self, value: Any, path: str) -> None:
        error = self.object(value, path)
        for key in ("id", "status", "code", "title", "detail"):
            if key in error:
                self.string(error[key], _join(path, key))
        if "source" in error:
            for key, item in self.object(error["source"], _join(path, "source")).items():
                self.string(item, _join(_join(path, "source"), str(key)))
        self.optional_json_object(error, "meta", path)


def _check_hello(c: _Checker, m: dict[str, Any]) -> None:
    for index, version in enumerate(c.array(m.get("versions"), "versions")):
        c.integer(version, _join("versions", index))
    if "token" in m:
        c.string(m["token"], "token")
    if "client" not in m:
        return
    client = c.object(m["client"], "client")
    c.name(client.get("name"), "client.name")
    c.name(client.get("version"), "client.version")


def _check_join(c: _Checker, m: dict[str, Any]) -> None:
    c.name(m.get("id"), "id")
    c.name(m.get("room"), "room")
    c.optional_name(m, "since", "")


def _check_leave(c: _Checker, m: dict[str, Any]) -> None:
    c.name(m.get("id"), "id")
    c.name(m.get("room"), "room")


def _check_write(c: _Checker, m: dict[str, Any]) -> None:
    c.name(m.get("id"), "id")
    c.partial = is_user_room(c.name(m.get("room"), "room"))
    c.store_op(m.get("op"), "op")


def _check_ping(c: _Checker, m: dict[str, Any]) -> None:
    c.name(m.get("id"), "id")


def _check_doc_update(c: _Checker, m: dict[str, Any]) -> None:
    c.name(m.get("room"), "room")
    c.name(m.get("doc"), "doc")
    c.base64(m.get("update"), "update")
    c.optional_name(m, "origin", "")


def _check_doc_sync(c: _Checker, m: dict[str, Any]) -> None:
    c.name(m.get("room"), "room")
    c.name(m.get("doc"), "doc")
    step = m.get("step")
    if isinstance(step, bool):
        c.fail("step", "must be 1 or 2")
    if step == 1:
        c.base64(m.get("stateVector"), "stateVector")
    elif step == 2:
        c.base64(m.get("update"), "update")
    else:
        c.fail("step", "must be 1 or 2")


def _check_awareness(c: _Checker, m: dict[str, Any]) -> None:
    c.name(m.get("room"), "room")
    c.optional_name(m, "clientId", "")
    if m.get("state") is not None:
        c.json_object(m["state"], "state")


def _check_welcome(c: _Checker, m: dict[str, Any]) -> None:
    c.integer(m.get("version"), "version")
    c.name(m.get("session"), "session")
    if "user" in m:
        c.name(c.object(m["user"], "user").get("id"), "user.id")


def _check_ack(c: _Checker, m: dict[str, Any]) -> None:
    c.name(m.get("ref"), "ref")
    c.optional_name(m, "cursor", "")
    if "reset" in m and not isinstance(m["reset"], bool):
        c.fail("reset", "must be a boolean")
    if "document" in m:
        c.document(m["document"], "document")


def _check_reject(c: _Checker, m: dict[str, Any]) -> None:
    c.name(m.get("ref"), "ref")
    status = c.integer(m.get("status"), "status")
    if not 400 <= status <= 499:
        c.fail("status", "must be a 4xx status")
    for index, error in enumerate(c.array(m.get("errors"), "errors")):
        c.api_error(error, _join("errors", index))


def _check_error(c: _Checker, m: dict[str, Any]) -> None:
    c.optional_name(m, "ref", "")
    if m.get("code") not in ERROR_CODES:
        c.fail("code", "is not a known code")
    c.string(m.get("message"), "message")


def _check_feed(c: _Checker, m: dict[str, Any]) -> None:
    c.name(m.get("room"), "room")
    c.name(m.get("cursor"), "cursor")
    ops = c.array(m.get("ops"), "ops")
    if len(ops) > c.limits["max_ops"]:
        c.fail("ops", f"has more than {c.limits['max_ops']} ops", "too-large")
    for index, op in enumerate(ops):
        c.store_op(op, _join("ops", index))


def _check_pong(c: _Checker, m: dict[str, Any]) -> None:
    c.name(m.get("ref"), "ref")


# The checks of each message type, after `type`.
_BODIES: dict[str, Callable[[_Checker, dict[str, Any]], None]] = {
    "hello": _check_hello,
    "join": _check_join,
    "leave": _check_leave,
    "write": _check_write,
    "ping": _check_ping,
    "doc-update": _check_doc_update,
    "doc-sync": _check_doc_sync,
    "awareness": _check_awareness,
    "welcome": _check_welcome,
    "ack": _check_ack,
    "reject": _check_reject,
    "error": _check_error,
    "feed": _check_feed,
    "pong": _check_pong,
}
