"""The wire protocol (docs/protocol.md), as @dovetail-ts/protocol has it.

``parse`` is the trust boundary: the server calls it on each frame before it uses the frame.
"""

from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass
from typing import Any

ERROR_CODES = (
    "invalid-message",
    "too-large",
    "unsupported-version",
    "unauthorized",
    "forbidden",
    "not-joined",
    "rate-limited",
    "internal",
)
CLIENT_TYPES = ("hello", "join", "leave", "write", "ping", "doc-update", "doc-sync", "awareness")
SERVER_TYPES = ("welcome", "ack", "reject", "error", "feed", "pong", "doc-update", "doc-sync", "awareness")
SUPPORTED_VERSIONS = (1,)
NOTIFICATION_TYPE = "notification"
DEFAULT_LIMITS: dict[str, int] = {
    "max_message_bytes": 1024 * 1024,
    "max_name_length": 256,
    "max_ops": 1000,
    "max_depth": 32,
}

BASE64 = re.compile(r"\A(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?\Z")
DATE_TIME = re.compile(
    r"\A\d{4}-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))\Z", re.ASCII
)
# The hour 24 is only the end of a day: 24:00:00.
AFTER_MIDNIGHT = re.compile(r"T24:(?!00:00(?:\.0+)?[Z+-])")
# The range of each field of DATE_TIME, as ``Date.parse`` of JavaScript checks it.
DATE_TIME_RANGES = ((1, 12), (1, 31), (0, 24), (0, 59), (0, 59), (0, 23), (0, 59))
# The nesting that the JSON text can have above ``max_depth``: the fields that ``json`` checks are
# at most 7 levels below the root (feed, ops, op, document, included, resource, relationships).
WRAPPER_DEPTH = 8
USER_ROOM_PREFIX = "user:"


@dataclass(frozen=True)
class ParseError:
    """Why a message is not valid: the code, the path of the first wrong field, and a text."""

    code: str
    path: str
    message: str


@dataclass(frozen=True)
class Result:
    """The result of ``parse``: a message, or an error."""

    message: dict[str, Any] | None
    error: ParseError | None

    @property
    def ok(self) -> bool:
        return self.error is None


class Failure(Exception):
    """A check that failed."""

    def __init__(self, path: str, message: str, code: str = "invalid-message") -> None:
        super().__init__(message)
        self.path = path
        self.code = code


def parse(value: Any, *, sender: str | None = None, limits: dict[str, int] | None = None) -> Result:
    """Checks that ``value`` (a frame as text, or a parsed dict) is a valid message.

    It never raises. ``sender`` is the side that sent it: ``"client"``, ``"server"`` or None for
    both.
    """
    checker = Checker({**DEFAULT_LIMITS, **(limits or {})})
    try:
        if isinstance(value, bytes | bytearray):
            checker.fail("", "is not valid UTF-8")
        parsed = checker.json_text(value) if isinstance(value, str) else value
        return Result(checker.message(parsed, sender), None)
    except Failure as failure:
        where = failure.path or "the message"
        return Result(None, ParseError(failure.code, failure.path, f"{where} {failure}"))
    except Exception:
        # ``parse`` never raises: an input that a check did not expect is not a valid message.
        return Result(None, ParseError("invalid-message", "", "the message is not valid"))


def is_date_time(text: str) -> bool:
    """True when the text is an ISO 8601 date-time with each field in range."""
    match = DATE_TIME.match(text)
    if not match or AFTER_MIDNIGHT.search(text):
        return False
    return all(
        value is None or low <= int(value) <= high
        for value, (low, high) in zip(match.groups(), DATE_TIME_RANGES, strict=True)
    )


def encode(message: dict[str, Any]) -> str:
    """One message as one frame: JSON on one line."""
    return json.dumps(message, separators=(",", ":"), ensure_ascii=False)


def negotiate_version(
    client_versions: Any, server_versions: tuple[int, ...] = SUPPORTED_VERSIONS
) -> int | None:
    """The highest version in both lists, or None."""
    if not isinstance(client_versions, list):
        return None
    common = [v for v in client_versions if not isinstance(v, bool) and v in server_versions]
    return max(common) if common else None


def user_room(user_id: str) -> str:
    """The per-user room of a user (ADR 0009)."""
    if not str(user_id):
        raise ValueError("user_room needs a user id")
    return f"{USER_ROOM_PREFIX}{user_id}"


def is_user_room(room: str) -> bool:
    return room.startswith(USER_ROOM_PREFIX) and len(room) > len(USER_ROOM_PREFIX)


def _utf16_length(text: str) -> int:
    """The length in UTF-16 units, as the length of a JavaScript string."""
    return len(text) + sum(1 for char in text if ord(char) > 0xFFFF)


def _nesting(text: str) -> int:
    """The deepest nesting of arrays and objects in a JSON text."""
    depth = deepest = 0
    in_string = escaped = False
    for char in text:
        if in_string:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                in_string = False
        elif char == '"':
            in_string = True
        elif char in "[{":
            depth += 1
            deepest = max(deepest, depth)
        elif char in "]}":
            depth -= 1
    return deepest


def _refuse_constant(name: str) -> Any:
    raise ValueError(f"{name} is not JSON")


_TYPES = {"client": CLIENT_TYPES, "server": SERVER_TYPES}
_ALL_TYPES = CLIENT_TYPES + SERVER_TYPES


class Checker:
    """The checks of one message, with the limits and the path of each field."""

    def __init__(self, limits: dict[str, int]) -> None:
        self.limits = limits
        # True in a client write to a per-user room: a notification can be partial there.
        self.partial = False

    def fail(self, path: str, message: str, code: str = "invalid-message") -> Any:
        raise Failure(path, message, code)

    def message(self, value: Any, sender: str | None) -> dict[str, Any]:
        """A message that ``sender`` can send, with the check of its type."""
        message = self.object(value, "")
        kind = message.get("type")
        if not isinstance(kind, str) or kind not in _TYPES.get(sender or "", _ALL_TYPES):
            self.fail("type", f"is not a {sender or 'known'} message type")
        getattr(self, "check_" + kind.replace("-", "_"))(message)
        return message

    def json_text(self, text: str) -> Any:
        maximum = self.limits["max_message_bytes"]
        # A character is at most 4 bytes, so a short text needs no encode.
        if len(text) > maximum:
            self.fail("", f"is larger than {maximum} bytes", "too-large")
        try:
            size = len(text.encode("utf-8"))
        except UnicodeEncodeError:
            self.fail("", "is not valid UTF-8")
        if size > maximum:
            self.fail("", f"is larger than {maximum} bytes", "too-large")
        if _nesting(text) > self.limits["max_depth"] + WRAPPER_DEPTH:
            self.fail("", f"is nested deeper than {self.limits['max_depth']}", "too-large")
        try:
            return json.loads(text, parse_constant=_refuse_constant)
        except (ValueError, RecursionError):
            self.fail("", "is not JSON")

    @staticmethod
    def join(path: str, key: str | int) -> str:
        if isinstance(key, int):
            return f"{path}[{key}]"
        return f"{path}.{key}" if path else key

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
            # A lone surrogate (as "\ud800" in JSON) is not valid UTF-8.
            self.fail(path, "must be valid UTF-8")
        return value

    def name(self, value: Any, path: str) -> str:
        text = self.string(value, path)
        if not text:
            self.fail(path, "must not be empty")
        if _utf16_length(text) > self.limits["max_name_length"]:
            self.fail(path, f"is longer than {self.limits['max_name_length']}", "too-large")
        return text

    def optional_name(self, record: dict[str, Any], key: str, path: str) -> None:
        if key in record:
            self.name(record[key], self.join(path, key))

    def base64(self, value: Any, path: str) -> None:
        if not BASE64.match(self.string(value, path)):
            self.fail(path, "must be base64")

    def integer(self, value: Any, path: str) -> int:
        if isinstance(value, bool) or not isinstance(value, int):
            self.fail(path, "must be an integer")
        return value

    def array(self, value: Any, path: str) -> list[Any]:
        if not isinstance(value, list):
            self.fail(path, "must be an array")
        return value

    def json(self, value: Any, path: str, depth: int = 0) -> None:
        """Any JSON value, within ``max_depth``."""
        if not isinstance(value, list | dict):
            return self.json_scalar(value, path)
        if depth >= self.limits["max_depth"]:
            self.fail(path, f"is nested deeper than {self.limits['max_depth']}", "too-large")
        if isinstance(value, list):
            for index, item in enumerate(value):
                self.json(item, self.join(path, index), depth + 1)
        else:
            for key, item in value.items():
                self.json(item, self.join(path, str(key)), depth + 1)
        return None

    def json_scalar(self, value: Any, path: str) -> None:
        if isinstance(value, str):
            self.string(value, path)
        elif isinstance(value, float):
            if not math.isfinite(value):
                self.fail(path, "must be a finite number")
        elif value is not None and not isinstance(value, bool | int):
            self.fail(path, "must be a JSON value")

    def json_object(self, value: Any, path: str) -> None:
        self.object(value, path)
        self.json(value, path)

    def optional_json_object(self, record: dict[str, Any], key: str, path: str) -> None:
        if key in record:
            self.json_object(record[key], self.join(path, key))

    def identifier(self, value: Any, path: str) -> None:
        ref = self.object(value, path)
        self.name(ref.get("type"), self.join(path, "type"))
        self.name(ref.get("id"), self.join(path, "id"))

    def resource(self, value: Any, path: str) -> None:
        resource = self.object(value, path)
        kind = self.name(resource.get("type"), self.join(path, "type"))
        self.name(resource.get("id"), self.join(path, "id"))
        self.optional_json_object(resource, "attributes", path)
        if "relationships" in resource:
            at = self.join(path, "relationships")
            for key, relationship in self.object(resource["relationships"], at).items():
                self.relationship(relationship, self.join(at, key))
        self.optional_json_object(resource, "links", path)
        self.optional_json_object(resource, "meta", path)
        if kind == NOTIFICATION_TYPE:
            self.notification(resource, path)

    def relationship(self, value: Any, path: str) -> None:
        data = self.object(value, path).get("data")
        at = self.join(path, "data")
        if isinstance(data, list):
            for index, ref in enumerate(data):
                self.identifier(ref, self.join(at, index))
        elif data is not None:
            self.identifier(data, at)
        self.json(value, path)

    def notification(self, resource: dict[str, Any], path: str) -> None:
        """A partial notification (a client write to the per-user room) can leave out each field."""
        if self.partial and "attributes" not in resource:
            return
        at = f"{path}.attributes"
        self.notification_attributes(self.object(resource.get("attributes"), at), at)
        if self.partial and "relationships" not in resource:
            return
        relationships = self.object(resource.get("relationships"), f"{path}.relationships")
        for key in ("actor", "target"):
            relationship = self.object(relationships.get(key), f"{path}.relationships.{key}")
            self.identifier(relationship.get("data"), f"{path}.relationships.{key}.data")

    def notification_attributes(self, attributes: dict[str, Any], path: str) -> None:
        if not self.partial or "verb" in attributes:
            self.name(attributes.get("verb"), f"{path}.verb")
        if not self.partial or "createdAt" in attributes:
            self.date_time(attributes.get("createdAt"), f"{path}.createdAt")
        # These times can be null.
        for key in ("readAt", "seenAt", "archivedAt"):
            if attributes.get(key) is not None:
                self.date_time(attributes[key], f"{path}.{key}")

    def date_time(self, value: Any, path: str) -> None:
        if not is_date_time(self.string(value, path)):
            self.fail(path, "must be an ISO 8601 date-time")

    def document(self, value: Any, path: str) -> None:
        document = self.object(value, path)
        if "data" not in document:
            self.fail(self.join(path, "data"), "is required")
        data = document["data"]
        if isinstance(data, list):
            self.resources(data, self.join(path, "data"))
        elif data is not None:
            self.resource(data, self.join(path, "data"))
        if "included" in document:
            self.resources(document["included"], self.join(path, "included"))
        self.optional_json_object(document, "meta", path)

    def resources(self, value: Any, path: str) -> None:
        for index, item in enumerate(self.array(value, path)):
            self.resource(item, self.join(path, index))

    def store_op(self, value: Any, path: str) -> None:
        op = self.object(value, path)
        if op.get("op") == "upsert":
            self.document(op.get("document"), self.join(path, "document"))
        elif op.get("op") == "delete":
            self.identifier(op.get("ref"), self.join(path, "ref"))
        else:
            self.fail(self.join(path, "op"), "must be 'upsert' or 'delete'")

    def api_error(self, value: Any, path: str) -> None:
        error = self.object(value, path)
        for key in ("id", "status", "code", "title", "detail"):
            if key in error:
                self.string(error[key], self.join(path, key))
        if "source" in error:
            source = self.object(error["source"], self.join(path, "source"))
            for key, item in source.items():
                self.string(item, self.join(self.join(path, "source"), key))
        self.optional_json_object(error, "meta", path)

    def check_hello(self, m: dict[str, Any]) -> None:
        for index, version in enumerate(self.array(m.get("versions"), "versions")):
            self.integer(version, self.join("versions", index))
        if "token" in m:
            self.string(m["token"], "token")
        if "client" not in m:
            return
        client = self.object(m["client"], "client")
        self.name(client.get("name"), "client.name")
        self.name(client.get("version"), "client.version")

    def check_join(self, m: dict[str, Any]) -> None:
        self.name(m.get("id"), "id")
        self.name(m.get("room"), "room")
        self.optional_name(m, "since", "")

    def check_leave(self, m: dict[str, Any]) -> None:
        self.name(m.get("id"), "id")
        self.name(m.get("room"), "room")

    def check_write(self, m: dict[str, Any]) -> None:
        self.name(m.get("id"), "id")
        self.partial = is_user_room(self.name(m.get("room"), "room"))
        self.store_op(m.get("op"), "op")

    def check_ping(self, m: dict[str, Any]) -> None:
        self.name(m.get("id"), "id")

    def check_doc_update(self, m: dict[str, Any]) -> None:
        self.name(m.get("room"), "room")
        self.name(m.get("doc"), "doc")
        self.base64(m.get("update"), "update")
        self.optional_name(m, "origin", "")

    def check_doc_sync(self, m: dict[str, Any]) -> None:
        self.name(m.get("room"), "room")
        self.name(m.get("doc"), "doc")
        step = m.get("step")
        if step == 1 and not isinstance(step, bool):
            self.base64(m.get("stateVector"), "stateVector")
        elif step == 2 and not isinstance(step, bool):
            self.base64(m.get("update"), "update")
        else:
            self.fail("step", "must be 1 or 2")

    def check_awareness(self, m: dict[str, Any]) -> None:
        self.name(m.get("room"), "room")
        self.optional_name(m, "clientId", "")
        if m.get("state") is not None:
            self.json_object(m["state"], "state")

    def check_welcome(self, m: dict[str, Any]) -> None:
        self.integer(m.get("version"), "version")
        self.name(m.get("session"), "session")
        if "user" in m:
            self.name(self.object(m["user"], "user").get("id"), "user.id")

    def check_ack(self, m: dict[str, Any]) -> None:
        self.name(m.get("ref"), "ref")
        self.optional_name(m, "cursor", "")
        if "reset" in m and not isinstance(m["reset"], bool):
            self.fail("reset", "must be a boolean")
        if "document" in m:
            self.document(m["document"], "document")

    def check_reject(self, m: dict[str, Any]) -> None:
        self.name(m.get("ref"), "ref")
        status = self.integer(m.get("status"), "status")
        if not 400 <= status <= 499:
            self.fail("status", "must be a 4xx status")
        for index, error in enumerate(self.array(m.get("errors"), "errors")):
            self.api_error(error, self.join("errors", index))

    def check_error(self, m: dict[str, Any]) -> None:
        self.optional_name(m, "ref", "")
        if m.get("code") not in ERROR_CODES:
            self.fail("code", "is not a known code")
        self.string(m.get("message"), "message")

    def check_feed(self, m: dict[str, Any]) -> None:
        self.name(m.get("room"), "room")
        self.name(m.get("cursor"), "cursor")
        ops = self.array(m.get("ops"), "ops")
        if len(ops) > self.limits["max_ops"]:
            self.fail("ops", f"has more than {self.limits['max_ops']} ops", "too-large")
        for index, op in enumerate(ops):
            self.store_op(op, self.join("ops", index))

    def check_pong(self, m: dict[str, Any]) -> None:
        self.name(m.get("ref"), "ref")
