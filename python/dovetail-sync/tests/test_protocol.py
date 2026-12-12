"""The port of ruby/dovetail/spec/dovetail/protocol_spec.rb, and the rules that only Python needs."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

import pytest

import dovetail_sync
from dovetail_sync import protocol

ROOT = Path(__file__).resolve().parents[3]

DOC = {"data": {"type": "note", "id": "1", "attributes": {"title": "Plan"}}}
CLIENT = [
    {"type": "hello", "versions": [1], "token": "t", "client": {"name": "d", "version": "1"}},
    {"type": "join", "id": "r1", "room": "note:1", "since": "c9"},
    {"type": "leave", "id": "r3", "room": "note:1"},
    {"type": "write", "id": "r4", "room": "note:1", "op": {"op": "upsert", "document": DOC}},
    {"type": "write", "id": "r5", "room": "n", "op": {"op": "delete", "ref": {"type": "note", "id": "1"}}},
    {"type": "doc-update", "room": "note:1", "doc": "body", "update": "AAEC"},
    {"type": "doc-sync", "room": "note:1", "doc": "body", "step": 1, "stateVector": ""},
    {"type": "awareness", "room": "note:1", "state": None},
    {"type": "ping", "id": "p1"},
]


def failure(frame: Any, **options: Any) -> dict[str, Any]:
    result = protocol.parse(frame, **options)
    if result.ok:
        raise AssertionError("the message was accepted")
    assert result.error is not None
    return result.error


def write_to(room: str, data: Any) -> dict[str, Any]:
    return {"type": "write", "id": "w1", "room": room, "op": {"op": "upsert", "document": {"data": data}}}


def test_accepts_each_client_message_as_text_and_as_a_dict() -> None:
    for message in CLIENT:
        assert protocol.parse(json.dumps(message), from_="client").message == message
        assert protocol.parse(message, from_="client").ok


def test_accepts_server_messages_from_the_server_only() -> None:
    welcome = {"type": "welcome", "version": 1, "session": "s1"}
    assert protocol.parse(welcome, from_="server").ok
    error = failure(welcome, from_="client")
    assert error["code"] == "invalid-message"
    assert error["path"] == "type"


def test_names_the_path_of_the_first_wrong_field() -> None:
    assert failure('{"type":"join","id":"r1"}')["path"] == "room"
    assert failure({"type": "hello", "versions": [1, "two"]})["path"] == "versions[1]"
    bad = {
        "type": "write",
        "id": "r",
        "room": "a",
        "op": {"op": "upsert", "document": {"data": [{"type": "n", "id": "1"}, {"type": "n"}]}},
    }
    assert failure(bad)["path"] == "op.document.data[1].id"
    assert failure({"type": "doc-update", "room": "a", "doc": "d", "update": "%%%"})["path"] == "update"
    assert failure({"type": "doc-sync", "room": "a", "doc": "d", "step": 3})["path"] == "step"


def test_accepts_a_partial_notification_only_in_a_client_write_to_a_per_user_room() -> None:
    partial = {"type": "notification", "id": "n1", "attributes": {"readAt": "2026-12-03T10:00:00Z"}}
    assert protocol.parse(write_to("user:u1", partial), from_="client").ok
    assert protocol.parse(write_to("user:u1", {"type": "notification", "id": "n1"}), from_="client").ok
    assert failure(write_to("note:1", partial), from_="client")["path"] == "op.document.data.attributes.verb"
    bad = {**partial, "attributes": {"readAt": "yesterday"}}
    assert failure(write_to("user:u1", bad), from_="client")["path"] == "op.document.data.attributes.readAt"
    feed = {
        "type": "feed",
        "room": "user:u1",
        "cursor": "c1",
        "ops": [{"op": "upsert", "document": {"data": partial}}],
    }
    assert failure(feed, from_="server")["path"] == "ops[0].document.data.attributes.verb"


def test_accepts_an_ack_with_reset_and_refuses_a_reset_that_is_not_a_boolean() -> None:
    assert protocol.parse({"type": "ack", "ref": "j1", "cursor": "c3", "reset": True}, from_="server").ok
    assert failure({"type": "ack", "ref": "j1", "reset": "yes"}, from_="server")["path"] == "reset"


def test_refuses_text_that_is_not_json_and_json_that_is_not_an_object() -> None:
    error = failure("{nope")
    assert (error["code"], error["path"]) == ("invalid-message", "")
    assert failure("[1]")["path"] == ""


def test_applies_the_limits_with_the_code_too_large() -> None:
    assert failure("x" * 40, limits={"max_message_bytes": 10})["code"] == "too-large"
    error = failure({"type": "join", "id": "r" * 300, "room": "a"})
    assert (error["code"], error["path"]) == ("too-large", "id")
    deep: dict[str, Any] = {"type": "awareness", "room": "a", "state": {}}
    inner = deep["state"]
    for _ in range(40):
        inner["x"] = {}
        inner = inner["x"]
    assert failure(deep)["code"] == "too-large"
    assert failure("[" * 200 + "]" * 200)["code"] == "too-large"


def test_checks_the_fields_of_a_notification_resource() -> None:
    n: dict[str, Any] = {
        "type": "notification",
        "id": "n1",
        "attributes": {"verb": "commented", "createdAt": "yesterday", "readAt": None, "seenAt": None},
        "relationships": {
            "actor": {"data": {"type": "user", "id": "u1"}},
            "target": {"data": {"type": "note", "id": "1"}},
        },
    }
    write = {"type": "write", "id": "w", "room": "user:u1", "op": {"op": "upsert", "document": {"data": n}}}
    assert failure(write)["path"] == "op.document.data.attributes.createdAt"
    n["attributes"]["createdAt"] = "2026-12-03T10:00:00.000Z"
    assert protocol.parse(write).ok


def test_negotiates_the_highest_common_version() -> None:
    assert protocol.negotiate_version([1, 2], [1]) == 1
    assert protocol.negotiate_version([9], [1]) is None


def test_names_the_per_user_room() -> None:
    assert protocol.user_room("u1") == "user:u1"
    assert protocol.is_user_room("user:u1") is True
    assert protocol.is_user_room("user:") is False
    with pytest.raises(ValueError):
        protocol.user_room("")


def test_never_raises_also_on_a_string_that_is_not_valid_utf8() -> None:
    # A Python string with a lone surrogate is the string of bytes that are not UTF-8.
    bad = "\udcff\udcfe"
    update = {"type": "doc-update", "room": "a", "doc": "d", "update": bad}
    error = failure(update)
    assert (error["code"], error["path"]) == ("invalid-message", "update")
    frame = json.dumps({**update, "update": "AA=="})
    assert failure(frame.encode("utf-8").replace(b"AA==", b"\xff\xfe"))["code"] == "invalid-message"
    assert failure(frame.replace("AA==", bad))["code"] == "invalid-message"
    assert failure({"type": "join", "id": bad, "room": "a"})["path"] == "id"
    assert failure({"type": "awareness", "room": "a", "state": {"x": bad}})["path"] == "state.x"


PARITY = json.loads((ROOT / "packages/protocol/tests/parity.json").read_text(encoding="utf-8"))


def snake(key: str) -> str:
    return re.sub(r"([A-Z])", lambda m: "_" + m.group(1).lower(), key)


@pytest.mark.parametrize("case", PARITY, ids=[c["name"] for c in PARITY])
def test_parity_with_dovetail_ts_protocol(case: dict[str, Any]) -> None:
    limits = {snake(key): value for key, value in (case.get("limits") or {}).items()}
    for given in (case["message"], json.dumps(case["message"])):
        result = protocol.parse(given, from_=case["from"], limits=limits)
        if case.get("ok"):
            assert result.error is None
        else:
            assert result.error is not None
            assert (result.error["code"], result.error["path"]) == (case["code"], case["path"])


def test_has_the_error_codes_of_dovetail_ts_protocol() -> None:
    source = (ROOT / "packages/protocol/src/messages.ts").read_text(encoding="utf-8")
    for code in protocol.ERROR_CODES:
        assert f"'{code}'" in source


def test_speaks_the_protocol_version_of_dovetail_ts_protocol() -> None:
    source = (ROOT / "packages/protocol/src/version.ts").read_text(encoding="utf-8")
    assert f"export const PROTOCOL_VERSION = {dovetail_sync.PROTOCOL_VERSION}\n" in source


# The rules that only Python needs.


def test_checks_the_depth_of_the_text_before_json_parses_it() -> None:
    # 100,000 levels: json.loads would raise RecursionError.
    error = failure("[" * 100_000 + "]" * 100_000)
    assert error["code"] == "too-large"
    assert error["message"] == "the message is nested deeper than 32"
    assert failure('{"a":' * 50 + "1" + "}" * 50)["code"] == "too-large"
    # The limit is max_depth + 8 levels, so the fields under the wrappers have their own check.
    assert failure("[" * 40 + "]" * 40)["code"] == "invalid-message"
    assert failure("[" * 41 + "]" * 41)["code"] == "too-large"


def test_does_not_count_brackets_in_strings() -> None:
    state = {"x": "[" * 1000 + '\\"{' * 100}
    assert protocol.parse(json.dumps({"type": "awareness", "room": "a", "state": state}), from_="client").ok


def test_refuses_nan_and_infinity() -> None:
    for constant in ("NaN", "Infinity", "-Infinity"):
        error = failure('{"type":"awareness","room":"a","state":{"x":' + constant + "}}")
        assert (error["code"], error["path"]) == ("invalid-message", "")
        assert error["message"] == "the message is not JSON"
    error = failure('{"type":"awareness","room":"a","state":{"x":1e999}}')
    assert (error["path"], error["message"]) == ("state.x", "state.x must be a finite number")
    assert failure({"type": "awareness", "room": "a", "state": {"x": float("nan")}})["path"] == "state.x"


def test_refuses_text_that_is_not_utf8_after_the_size_check() -> None:
    error = failure(b'{"type":"ping","id":"\xff"}')
    assert (error["code"], error["message"]) == ("invalid-message", "the message is not valid UTF-8")
    assert failure('{"type":"ping","id":"\ud800"}')["message"] == "the message is not valid UTF-8"
    assert failure(b"\xff" * 40, limits={"max_message_bytes": 10})["code"] == "too-large"
    assert failure("\ud800" * 40, limits={"max_message_bytes": 10})["code"] == "too-large"
    # A JSON escape of a lone surrogate gives a string that is not valid UTF-8.
    error = failure('{"type":"ping","id":"\\ud800"}')
    assert (error["path"], error["message"]) == ("id", "id must be valid UTF-8")


def test_counts_the_size_in_utf8_bytes() -> None:
    frame = json.dumps({"type": "ping", "id": "é" * 10}, ensure_ascii=False)
    assert len(frame) <= 40 < len(frame.encode("utf-8"))
    assert failure(frame, limits={"max_message_bytes": 40})["code"] == "too-large"
    assert protocol.parse(frame.encode("utf-8"), from_="client").ok


def test_a_bool_is_not_an_integer() -> None:
    assert failure({"type": "hello", "versions": [True]})["path"] == "versions[0]"
    assert (
        failure({"type": "doc-sync", "room": "a", "doc": "d", "step": True, "update": ""})["path"] == "step"
    )
    assert failure({"type": "ack", "ref": "j1", "reset": 1}, from_="server")["path"] == "reset"
    assert (
        failure({"type": "reject", "ref": "w", "status": True, "errors": []}, from_="server")["path"]
        == "status"
    )
    assert protocol.negotiate_version([True]) is None
    assert protocol.negotiate_version([1.0]) is None


def test_counts_the_length_of_a_name_in_utf16_units() -> None:
    assert protocol.parse({"type": "ping", "id": "😀" * 128}).ok
    assert failure({"type": "ping", "id": "😀" * 129})["code"] == "too-large"


def test_takes_only_ascii_digits_in_a_date_time() -> None:
    assert protocol.is_date_time("2026-12-03T10:00:00Z")
    assert not protocol.is_date_time("٢٠٢٦-12-03T10:00:00Z")
    assert not protocol.is_date_time("2026-12-03T10:00:00Z\n")
    assert not protocol.is_date_time(None)


def test_takes_only_the_exact_base64_alphabet() -> None:
    for good in ("", "AA==", "AAA=", "AAAA", "AAECAw=="):
        assert protocol.parse({"type": "doc-update", "room": "a", "doc": "d", "update": good}).ok
    for bad in ("A", "A===", "====", "AA=A", "AAAA\n", "ＡＡＡＡ"):
        assert failure({"type": "doc-update", "room": "a", "doc": "d", "update": bad})["path"] == "update"


def test_treats_a_recursion_error_as_too_large() -> None:
    deep: dict[str, Any] = {}
    inner = deep
    for _ in range(5000):
        inner["x"] = {}
        inner = inner["x"]
    error = failure({"type": "awareness", "room": "a", "state": deep}, limits={"max_depth": 1_000_000})
    assert error["code"] == "too-large"


def test_a_cycle_is_too_deep() -> None:
    cycle: dict[str, Any] = {}
    cycle["self"] = cycle
    assert failure({"type": "awareness", "room": "a", "state": cycle})["code"] == "too-large"


def test_never_raises_on_an_input_that_a_check_does_not_expect() -> None:
    value: Any = 42
    result = protocol.parse(value)
    assert result.error == {"code": "invalid-message", "path": "", "message": "the message must be an object"}


def test_encodes_compact_json_with_utf8() -> None:
    assert protocol.encode({"type": "ping", "id": "é"}) == '{"type":"ping","id":"é"}'
    # A lone surrogate in a key cannot go out as UTF-8, so it goes out as a JSON escape.
    text = protocol.encode({"\ud800": 1})
    assert text == '{"\\ud800":1}'
    assert json.loads(text) == {"\ud800": 1}
