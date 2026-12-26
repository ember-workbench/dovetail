import json
import re
from pathlib import Path

import pytest

from dovetail_sync import protocol

REPO = Path(__file__).resolve().parents[3]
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


def failure(frame, **options):
    result = protocol.parse(frame, **options)
    assert not result.ok, "the message was accepted"
    return result.error


def write(room, data):
    return {"type": "write", "id": "w1", "room": room, "op": {"op": "upsert", "document": {"data": data}}}


def test_accepts_each_client_message_as_text_and_as_a_dict():
    for message in CLIENT:
        assert protocol.parse(json.dumps(message), sender="client").message == message
        assert protocol.parse(message, sender="client").ok


def test_accepts_server_messages_from_the_server_only():
    welcome = {"type": "welcome", "version": 1, "session": "s1"}
    assert protocol.parse(welcome, sender="server").ok
    error = failure(welcome, sender="client")
    assert (error.code, error.path) == ("invalid-message", "type")


def test_names_the_path_of_the_first_wrong_field():
    assert failure('{"type":"join","id":"r1"}').path == "room"
    assert failure({"type": "hello", "versions": [1, "two"]}).path == "versions[1]"
    bad = write("a", [{"type": "n", "id": "1"}, {"type": "n"}])
    assert failure(bad).path == "op.document.data[1].id"
    assert failure({"type": "doc-update", "room": "a", "doc": "d", "update": "%%%"}).path == "update"
    assert failure({"type": "doc-sync", "room": "a", "doc": "d", "step": 3}).path == "step"


def test_a_boolean_is_not_an_integer():
    assert failure({"type": "hello", "versions": [True]}).path == "versions[0]"
    assert failure({"type": "doc-sync", "room": "a", "doc": "d", "step": True}).path == "step"
    assert failure({"type": "welcome", "version": True, "session": "s"}, sender="server").path == "version"


def test_accepts_a_partial_notification_only_in_a_client_write_to_a_per_user_room():
    partial = {"type": "notification", "id": "n1", "attributes": {"readAt": "2026-12-03T10:00:00Z"}}
    assert protocol.parse(write("user:u1", partial), sender="client").ok
    assert protocol.parse(write("user:u1", {"type": "notification", "id": "n1"}), sender="client").ok
    assert failure(write("note:1", partial), sender="client").path == "op.document.data.attributes.verb"
    bad = {**partial, "attributes": {"readAt": "yesterday"}}
    assert failure(write("user:u1", bad), sender="client").path == "op.document.data.attributes.readAt"
    feed = {
        "type": "feed",
        "room": "user:u1",
        "cursor": "c1",
        "ops": [{"op": "upsert", "document": {"data": partial}}],
    }
    assert failure(feed, sender="server").path == "ops[0].document.data.attributes.verb"


def test_accepts_an_ack_with_reset_and_refuses_a_reset_that_is_not_a_boolean():
    assert protocol.parse({"type": "ack", "ref": "j1", "cursor": "c3", "reset": True}, sender="server").ok
    assert failure({"type": "ack", "ref": "j1", "reset": "yes"}, sender="server").path == "reset"


def test_refuses_text_that_is_not_json_and_json_that_is_not_an_object():
    error = failure("{nope")
    assert (error.code, error.path) == ("invalid-message", "")
    assert failure("[1]").path == ""
    assert failure('{"type":"ping","id":NaN}').code == "invalid-message"
    assert failure(b'{"type":"ping","id":"p"}').code == "invalid-message"


REF = {"type": "note", "id": "1"}


def upsert(resource, **document):
    op = {"op": "upsert", "document": {"data": resource, **document}}
    return {"type": "feed", "room": "a", "cursor": "c1", "ops": [op]}


def attribute(value):
    return upsert({**REF, "attributes": {"x": value}})


@pytest.mark.parametrize(
    "message",
    [
        attribute([1, 1.5, True, None, "text", {"y": []}]),
        upsert(None),
        upsert({**REF, "relationships": {"a": {"data": [REF, REF]}, "b": {"data": None}, "c": {}}}),
        upsert([REF], included=[REF], meta={"x": 1}),
        {"type": "ack", "ref": "r", "cursor": "c1", "document": {"data": REF}},
        {
            "type": "reject",
            "ref": "r",
            "status": 422,
            "errors": [{"title": "t", "source": {"pointer": "/x"}}],
        },
        {"type": "error", "code": "internal", "message": "m", "ref": "r"},
        {"type": "welcome", "version": 1, "session": "s", "user": {"id": "u1"}},
        {"type": "pong", "ref": "p"},
        {"type": "doc-sync", "room": "a", "doc": "d", "step": 2, "update": "AAEC"},
    ],
)
def test_accepts_a_server_message_with_each_optional_field(message):
    assert protocol.parse(message, sender="server").error is None


@pytest.mark.parametrize(
    ("message", "path", "text"),
    [
        (attribute(float("inf")), "ops[0].document.data.attributes.x", "must be a finite number"),
        (attribute({"y": [object()]}), "ops[0].document.data.attributes.x.y[0]", "must be a JSON value"),
        (attribute("\ud800"), "ops[0].document.data.attributes.x", "must be valid UTF-8"),
        (upsert({**REF, "relationships": []}), "ops[0].document.data.relationships", "must be an object"),
        (
            upsert({**REF, "relationships": {"a": {"data": [REF, {"type": "note"}]}}}),
            "ops[0].document.data.relationships.a.data[1].id",
            "must be a string",
        ),
        (
            upsert({**REF, "relationships": {"a": {"data": "x"}}}),
            "ops[0].document.data.relationships.a.data",
            "must be an object",
        ),
        (
            upsert({**REF, "relationships": {"a": {"meta": float("nan")}}}),
            "ops[0].document.data.relationships.a.meta",
            "must be a finite number",
        ),
        (upsert({**REF, "links": 1}), "ops[0].document.data.links", "must be an object"),
        (upsert({**REF, "meta": 1}), "ops[0].document.data.meta", "must be an object"),
        (upsert(REF, included={}), "ops[0].document.included", "must be an array"),
        (upsert(REF, included=[1]), "ops[0].document.included[0]", "must be an object"),
        (upsert(REF, meta=1), "ops[0].document.meta", "must be an object"),
        (
            {"type": "feed", "room": "a", "cursor": "c", "ops": [{"op": "upsert", "document": {}}]},
            "ops[0].document.data",
            "is required",
        ),
        (
            {"type": "feed", "room": "a", "cursor": "c", "ops": [{"op": "add"}]},
            "ops[0].op",
            "must be 'upsert' or 'delete'",
        ),
        ({"type": "reject", "ref": "r", "status": 500, "errors": []}, "status", "must be a 4xx status"),
        ({"type": "reject", "ref": "r", "status": 399, "errors": []}, "status", "must be a 4xx status"),
        (
            {"type": "reject", "ref": "r", "status": 422, "errors": [{"title": 1}]},
            "errors[0].title",
            "must be a string",
        ),
        (
            {"type": "reject", "ref": "r", "status": 422, "errors": [{"source": {"pointer": 1}}]},
            "errors[0].source.pointer",
            "must be a string",
        ),
        ({"type": "error", "code": "other", "message": "m"}, "code", "is not a known code"),
        (
            {"type": "welcome", "version": 1, "session": "s", "user": {"id": ""}},
            "user.id",
            "must not be empty",
        ),
        ({"type": "doc-sync", "room": "a", "doc": "d", "step": 1}, "stateVector", "must be a string"),
        ({"type": "doc-sync", "room": "a", "doc": "d", "step": 2}, "update", "must be a string"),
        ({"type": "awareness", "room": "a", "state": []}, "state", "must be an object"),
        ({"type": "other"}, "type", "is not a server message type"),
    ],
)
def test_names_the_field_and_the_reason_of_each_check(message, path, text):
    error = failure(message, sender="server")
    assert (error.code, error.path, error.message) == ("invalid-message", path, f"{path} {text}")


@pytest.mark.parametrize("key", ["type", "relationships", "attributes", "verb", "createdAt", "readAt"])
def test_a_notification_of_the_server_needs_each_field(key):
    def notification():
        return {
            "type": "notification",
            "id": "n1",
            "attributes": {"verb": "v", "createdAt": "2026-12-03T10:00:00Z", "readAt": None},
            "relationships": {"actor": {"data": REF}, "target": {"data": REF}},
        }

    full, cut = notification(), notification()
    assert protocol.parse(upsert(full)).ok
    where = cut if key in cut else cut["attributes"]
    del where[key]
    # A time that can be null can also be missing.
    assert protocol.parse(upsert(cut)).ok is (key == "readAt")


@pytest.mark.parametrize("key", ["actor", "target"])
def test_a_notification_needs_its_actor_and_its_target_also_when_it_is_partial(key):
    data = {
        "type": "notification",
        "id": "n1",
        "attributes": {},
        "relationships": {"actor": {"data": REF}, "target": {"data": REF}},
    }
    message = write("user:u1", data)
    assert protocol.parse(message).ok
    del data["relationships"][key]
    assert failure(message).path == f"op.document.data.relationships.{key}"


@pytest.mark.parametrize(
    ("text", "code"),
    [
        ('{"type":"ping","id":"' + "\\\\" * 3 + '[[["}', None),
        ('{"type":"ping","id":"\\"[[["}', None),
        ("[]" * 60, "invalid-message"),
        ('"' + "[" * 60 + "\\", "invalid-message"),
        ("[" * 41 + "]" * 41, "too-large"),
        ("[" * 40 + "]" * 40, "invalid-message"),
        ('{"type":"ping","id":"' + "[" * 60 + '"}', None),
    ],
)
def test_counts_the_nesting_outside_the_strings_only(text, code):
    error = protocol.parse(text).error
    assert (error.code if error else None) == code


def test_applies_the_limits_with_the_code_too_large():
    assert failure("x" * 40, limits={"max_message_bytes": 10}).code == "too-large"
    # The limit is in bytes: 4 characters of 3 bytes each are over 10 bytes.
    assert failure("€" * 4, limits={"max_message_bytes": 10}).code == "too-large"
    error = failure({"type": "join", "id": "r" * 300, "room": "a"})
    assert (error.code, error.path) == ("too-large", "id")
    deep = {"type": "awareness", "room": "a", "state": {}}
    inner = deep["state"]
    for _ in range(40):
        inner["x"] = {}
        inner = inner["x"]
    assert failure(deep).code == "too-large"
    assert failure("[" * 200 + "]" * 200).code == "too-large"
    assert failure("[" * 100_000 + "]" * 100_000).code == "too-large"


def test_counts_a_name_in_utf_16_units_as_javascript():
    # One emoji is two UTF-16 units: 128 of them are 256 units, and 129 are over the limit.
    assert protocol.parse({"type": "ping", "id": "\U0001f600" * 128}).ok
    assert failure({"type": "ping", "id": "\U0001f600" * 129}).code == "too-large"


def test_a_bracket_in_a_string_is_not_nesting():
    state = {"text": "[" * 500}
    assert protocol.parse(json.dumps({"type": "awareness", "room": "a", "state": state})).ok


def test_checks_the_fields_of_a_notification_resource():
    notification = {
        "type": "notification",
        "id": "n1",
        "attributes": {"verb": "commented", "createdAt": "yesterday", "readAt": None, "seenAt": None},
        "relationships": {
            "actor": {"data": {"type": "user", "id": "u1"}},
            "target": {"data": {"type": "note", "id": "1"}},
        },
    }
    message = {
        "type": "feed",
        "room": "user:u1",
        "cursor": "c1",
        "ops": [{"op": "upsert", "document": {"data": notification}}],
    }
    assert failure(message).path == "ops[0].document.data.attributes.createdAt"
    notification["attributes"]["createdAt"] = "2026-12-03T10:00:00.000Z"
    assert protocol.parse(message).ok


@pytest.mark.parametrize(
    ("text", "valid"),
    [
        ("2026-12-03T23:59:59Z", True),
        ("2026-12-03T24:00:00.000Z", True),
        # ``Date.parse`` of JavaScript gives NaN for these: the hour 24 is only the end of a day.
        ("2026-12-03T24:30:00Z", False),
        ("2026-12-03T24:00:01Z", False),
        ("2026-12-03T24:00:00.5Z", False),
    ],
)
def test_the_hour_24_is_only_the_end_of_a_day(text, valid):
    assert protocol.is_date_time(text) is valid


def test_negotiates_the_highest_common_version():
    assert protocol.negotiate_version([1, 2], (1,)) == 1
    assert protocol.negotiate_version([9], (1,)) is None
    assert protocol.negotiate_version("1", (1,)) is None


def test_names_the_per_user_room():
    assert protocol.user_room("u1") == "user:u1"
    assert protocol.is_user_room("user:u1")
    assert not protocol.is_user_room("user:")
    with pytest.raises(ValueError):
        protocol.user_room("")


def test_never_raises_also_on_a_string_that_is_not_valid_utf_8():
    bad = "\ud800"
    update = {"type": "doc-update", "room": "a", "doc": "d", "update": bad}
    error = failure(update)
    assert (error.code, error.path) == ("invalid-message", "update")
    assert failure('{"type":"join","id":"\\ud800","room":"a"}').path == "id"
    assert failure({"type": "awareness", "room": "a", "state": {"x": bad}}).path == "state.x"
    assert failure(bad).code == "invalid-message"
    assert failure(object()).code == "invalid-message"


def test_encodes_a_message_as_one_line_of_json():
    assert protocol.encode({"type": "pong", "ref": "é\n"}) == '{"type":"pong","ref":"é\\n"}'


def snake(name):
    return re.sub(r"([A-Z])", lambda match: "_" + match.group(1).lower(), name)


# The parity cases of @dovetail-ts/protocol (packages/protocol/tests/parity.json).
PARITY = json.loads((REPO / "packages/protocol/tests/parity.json").read_text())


@pytest.mark.parametrize("case", PARITY, ids=[case["name"] for case in PARITY])
def test_parity(case):
    limits = {snake(key): value for key, value in (case.get("limits") or {}).items()}
    for value in (case["message"], json.dumps(case["message"])):
        result = protocol.parse(value, sender=case["from"], limits=limits)
        if case.get("ok"):
            assert result.error is None
        else:
            assert (result.error.code, result.error.path) == (case["code"], case["path"])


def test_has_the_error_codes_of_dovetail_ts_protocol():
    source = (REPO / "packages/protocol/src/messages.ts").read_text()
    for code in protocol.ERROR_CODES:
        assert f"'{code}'" in source
