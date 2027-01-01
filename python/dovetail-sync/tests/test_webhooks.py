import asyncio
import base64
import hashlib
import hmac
import json

import pytest

from dovetail_sync import webhooks
from dovetail_sync.asgi import DovetailASGI
from dovetail_sync.server import Server
from dovetail_sync.webhooks import MemoryWebhookStore, Webhooks, github, sign, standard, stripe

from .conftest import connect, zero_log
from .test_asgi import request
from .test_jobs import Otel
from .test_locks import Clock

SECRET = "whsec_" + base64.b64encode(b"a secret of the tests").decode()
USERS = {"u1": {"id": "u1"}, "admin": {"id": "admin", "admin": True}}


@pytest.fixture
def clock():
    return Clock()


@pytest.fixture
def server():
    return Server(
        authenticate=lambda token: USERS.get(token),
        authorize=lambda user, room, action: True,
        allow_anonymous=True,
        feed_log=zero_log(),
        on_warning=lambda message: None,
    )


class Http:
    """The requests that the outbox sends, and the answer for each one."""

    def __init__(self):
        self.sent = []
        self.answers = [200]

    async def __call__(self, url, headers, body, timeout):
        self.sent.append((url, headers, body))
        answer = self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]
        if isinstance(answer, Exception):
            raise answer
        return answer


@pytest.fixture
def http():
    return Http()


@pytest.fixture
def planned():
    return []


@pytest.fixture
def make(server, clock, http, planned):
    def build(**options):
        ids = iter(range(1, 100))
        defaults = {
            "clock": clock,
            "id": lambda: f"d{next(ids)}",
            "http": http,
            "otel": None,
            "scheduler": lambda id, at: planned.append((id, at)),
        }
        hooks = Webhooks(server, **{**defaults, **options})
        hooks.endpoint("crm", url="https://crm.example.com/hooks?key=1", secret=SECRET)
        return hooks

    return build


@pytest.fixture
def hooks(make):
    return make()


def states(wire):
    found = []
    for frame in wire.frames:
        for op in frame["ops"] if frame["type"] == "feed" else []:
            found.append(op["document"]["data"]["attributes"]["state"])
    wire.frames.clear()
    return found


def signed(id, body, at, secret=SECRET):
    return {
        "webhook-id": id,
        "webhook-timestamp": str(int(at)),
        "webhook-signature": sign(secret=secret, id=id, timestamp=int(at), body=body),
    }


class TestContract:
    def test_has_a_type_and_a_room(self):
        assert webhooks.TYPE == "webhook-delivery"
        assert webhooks.ROOM == "webhooks"

    def test_makes_a_url_safe_to_read(self):
        assert (
            webhooks.url_label("https://u:p@crm.example.com/hooks?key=1#x") == "https://crm.example.com/hooks"
        )
        assert webhooks.url_label("https://crm.example.com:8443") == "https://crm.example.com:8443/"
        assert webhooks.url_label("not a url") is None

    def test_leaves_out_only_the_default_port_of_the_scheme(self):
        label = webhooks.url_label
        assert label("http://crm.example.com:80/hooks") == "http://crm.example.com/hooks"
        assert label("https://crm.example.com:443/hooks") == "https://crm.example.com/hooks"
        assert label("http://crm.example.com:443/hooks") == "http://crm.example.com:443/hooks"
        assert label("https://crm.example.com:80/hooks") == "https://crm.example.com:80/hooks"

    def test_has_no_label_for_a_url_that_is_not_http_or_is_malformed(self):
        for url in (
            "ftp://crm.example.com/hooks",
            "https:///hooks",
            "https://[crm.example.com/",
            "https://crm.example.com:port/",
        ):
            assert webhooks.url_label(url) is None, url

    def test_allows_only_a_public_https_url(self):
        allowed = webhooks.is_public_https_url
        assert allowed("https://crm.example.com/hooks")
        for url in (
            "http://crm.example.com/",
            "https://localhost/",
            "https://10.0.0.1/",
            "https://[::1]/",
            "https://db/",
            "https://db.internal/",
            "https://printer.local/",
            "ftp://crm.example.com/",
            # Malformed: the bracket of an IPv6 address has no end.
            "https://[crm.example.com/",
        ):
            assert not allowed(url), url


class TestSignature:
    def test_signs_as_standard_webhooks(self):
        # The test vector of the Standard Webhooks specification.
        signature = sign(
            secret="whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
            id="msg_p5jXN8AQM9LWM0D4loKWxJek",
            timestamp=1614265330,
            body='{"test": 2432232314}',
        )
        assert signature == "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE="

    def test_verifies_a_standard_webhook(self):
        verify = standard(SECRET)
        body = '{"type":"invoice.paid"}'
        assert verify(signed("m1", body, 1000), body, 1000) == {"id": "m1", "event": "invoice.paid"}
        assert verify(signed("m1", body, 1000), body + " ", 1000) is None
        assert verify(signed("m1", body, 1000), body, 1000 + 301) is None
        assert verify(signed("m1", body, 1000, "whsec_b3RoZXI="), body, 1000) is None
        two = signed("m1", body, 1000)
        two["webhook-signature"] = "v1,AAAA " + two["webhook-signature"]
        assert verify(two, body, 1000) == {"id": "m1", "event": "invoice.paid"}
        assert verify({}, body, 1000) is None

    def test_verifies_a_github_webhook(self):
        body = '{"action":"opened"}'
        digest = hmac.new(b"s3", body.encode(), hashlib.sha256).hexdigest()
        headers = {
            "x-hub-signature-256": f"sha256={digest}",
            "x-github-delivery": "g1",
            "x-github-event": "issues",
        }
        assert github("s3")(headers, body, 0) == {"id": "g1", "event": "issues"}
        assert github("other")(headers, body, 0) is None

    def test_verifies_a_stripe_webhook(self):
        body = '{"id":"evt_1","type":"charge.succeeded"}'
        digest = hmac.new(b"s4", f"1000.{body}".encode(), hashlib.sha256).hexdigest()
        headers = {"stripe-signature": f"t=1000,v1={digest},v0=old"}
        assert stripe("s4")(headers, body, 1000) == {"id": "evt_1", "event": "charge.succeeded"}
        assert stripe("s4")(headers, body, 2000) is None
        assert stripe("other")(headers, body, 1000) is None


class TestOutbox:
    async def test_keeps_a_delivery_and_plans_the_first_attempt(self, server, hooks, planned, clock, http):
        _, wire, _ = await connect(server, "u1", "webhooks")
        delivery = await hooks.send("crm", event="invoice.paid", payload={"id": 7})
        assert delivery["id"] == "d1"
        assert delivery["attributes"] == {
            "direction": "out",
            "state": "pending",
            "event": "invoice.paid",
            "peer": "crm",
            "url": "https://crm.example.com/hooks",
            "attempts": 0,
            "maxAttempts": 6,
            "status": None,
            "error": None,
            "createdAt": "2026-12-11T09:00:00.000Z",
            "nextAttemptAt": None,
            "finishedAt": None,
            "durationMs": None,
            "traceparent": None,
        }
        assert planned == [("d1", clock.now)]
        assert http.sent == []
        assert states(wire) == ["pending"]

    async def test_sends_a_signed_request(self, server, hooks, http, clock):
        _, wire, _ = await connect(server, "u1", "webhooks")
        await hooks.send("crm", event="invoice.paid", payload={"id": 7})
        await hooks.attempt("d1")
        url, headers, body = http.sent[0]
        assert url == "https://crm.example.com/hooks?key=1"
        assert json.loads(body) == {
            "type": "invoice.paid",
            "timestamp": "2026-12-11T09:00:00.000Z",
            "data": {"id": 7},
        }
        assert headers["webhook-id"] == "d1"
        assert standard(SECRET)(headers, body, clock.now) == {"id": "d1", "event": "invoice.paid"}
        after = (await hooks.get("d1"))["attributes"]
        assert (after["state"], after["attempts"], after["status"]) == ("delivered", 1, 200)
        assert after["finishedAt"] == "2026-12-11T09:00:00.000Z"
        assert states(wire) == ["pending", "delivered"]

    async def test_tries_again_after_a_failure_with_a_longer_wait(self, hooks, http, planned, clock):
        http.answers = [503, TimeoutError(), 200]
        await hooks.send("crm", event="e", payload={})
        await hooks.attempt("d1")
        first = (await hooks.get("d1"))["attributes"]
        assert (first["state"], first["status"], first["error"]) == ("retrying", 503, "HTTP 503")
        assert first["nextAttemptAt"] == "2026-12-11T09:00:05.000Z"
        assert planned[-1] == ("d1", clock.now + 5)
        # An attempt before its time does nothing.
        await hooks.attempt("d1")
        assert len(http.sent) == 1
        clock.tick(5)
        await hooks.attempt("d1")
        second = (await hooks.get("d1"))["attributes"]
        assert (second["state"], second["status"], second["error"]) == (
            "retrying",
            None,
            "No answer in 10 seconds",
        )
        assert planned[-1] == ("d1", clock.now + 30)
        clock.tick(30)
        await hooks.attempt("d1")
        assert (await hooks.get("d1"))["attributes"]["state"] == "delivered"
        await hooks.attempt("d1")
        assert len(http.sent) == 3

    async def test_fails_after_the_last_attempt(self, make, http):
        hooks = make(backoff=[0])
        http.answers = [500]
        await hooks.send("crm", event="e", payload={})
        await hooks.attempt("d1")
        await hooks.attempt("d1")
        after = (await hooks.get("d1"))["attributes"]
        assert (after["state"], after["attempts"], after["maxAttempts"]) == ("failed", 2, 2)
        assert after["nextAttemptAt"] is None
        await hooks.attempt("d1")
        assert len(http.sent) == 2
        # A person asks for one more attempt.
        http.answers = [200]
        assert (await hooks.retry("d1"))["attributes"]["state"] == "delivered"
        assert await hooks.retry("none") is None

    async def test_does_not_send_to_a_url_that_is_not_allowed(self, make, http):
        hooks = make(backoff=[])
        hooks.endpoint("inside", url="https://10.0.0.8/hooks", secret=SECRET)
        await hooks.send("inside", event="e", payload={})
        await hooks.attempt("d1")
        after = (await hooks.get("d1"))["attributes"]
        assert (after["state"], after["error"]) == ("failed", "The URL is not allowed")
        await hooks.send("unknown", event="e", payload={})
        await hooks.attempt("d2")
        assert (await hooks.get("d2"))["attributes"]["error"] == "There is no endpoint with this name"
        assert http.sent == []

    async def test_finds_an_endpoint_of_the_app(self, make, http):
        async def endpoints(name):
            return {"url": f"https://{name}.example.com/in", "secret": "plain"}

        hooks = make(endpoints=endpoints)
        delivery = await hooks.send("acme", event="e", payload={})
        assert delivery["attributes"]["url"] == "https://acme.example.com/in"
        await hooks.attempt("d1")
        assert http.sent[0][0] == "https://acme.example.com/in"

    async def test_refuses_a_second_delivery_with_one_id(self, hooks):
        await hooks.send("crm", event="e", payload={}, id="x")
        with pytest.raises(ValueError, match="x"):
            await hooks.send("crm", event="e", payload={}, id="x")

    async def test_gives_the_deliveries_to_a_member_that_joins_later(self, server, make, clock):
        hooks = make(keep=60, limit=2)
        for index in range(3):
            await hooks.send("crm", event=f"e{index}", payload={})
        await hooks.send("crm", event="other", payload={}, rooms="team:1")
        await hooks.attempt("d3")
        _, wire, _ = await connect(server, "u1", "webhooks")
        assert states(wire) == ["pending", "delivered"]
        clock.tick(61)
        _, later, _ = await connect(server, "u1", "webhooks")
        assert states(later) == ["pending", "pending"]

    async def test_plans_the_attempts_that_are_due_on_resume(self, server, clock, http, planned):
        store = MemoryWebhookStore()
        first = Webhooks(
            server, store=store, clock=clock, id=lambda: "d1", otel=None, scheduler=lambda *a: None
        )
        first.endpoint("crm", url="https://crm.example.com/", secret=SECRET)
        await first.send("crm", event="e", payload={})
        second = Webhooks(
            server, store=store, clock=clock, http=http, otel=None, scheduler=lambda *a: planned.append(a)
        )
        assert await second.resume() == 1
        assert planned == [("d1", clock.now)]

    async def test_makes_the_attempts_that_are_due_in_one_call(self, hooks, http, clock):
        http.answers = [500]
        await hooks.send("crm", event="e", payload={})
        await hooks.send("crm", event="e", payload={})
        assert await hooks.run_due() == 2
        assert await hooks.run_due() == 0
        clock.tick(5)
        assert await hooks.run_due() == 2
        assert len(http.sent) == 4

    async def test_makes_an_attempt_at_its_time_and_not_before(self, hooks, http, clock):
        http.answers = [500]
        await hooks.send("crm", event="e", payload={})
        assert await hooks.run_due() == 1
        planned = clock.now + 5
        for early in (planned - 1, planned - 0.001):
            clock.now = early
            assert await hooks.run_due() == 0, early
        # A clock in seconds has a small error: less than a microsecond early is on time.
        clock.now = planned - 5e-7
        assert await hooks.run_due() == 1

    async def test_drops_a_finished_delivery_at_the_end_of_its_keep_time(self, server, make, clock):
        hooks = make(keep=60)
        await hooks.send("crm", event="e", payload={})
        await hooks.attempt("d1")
        clock.tick(59.999)
        _, before, _ = await connect(server, "u1", "webhooks")
        assert states(before) == ["delivered"]
        clock.tick(0.001)
        _, after, _ = await connect(server, "u1", "webhooks")
        assert states(after) == []

    async def test_makes_only_the_attempts_that_the_store_lets_it_claim(self, make, http, clock):
        claims = []

        class Shared(MemoryWebhookStore):
            def claim(self, id, now, until):
                claims.append((id, now, until))
                return id == "d2"

        hooks = make(store=Shared(), timeout=10)
        await hooks.send("crm", event="e", payload={})
        await hooks.send("crm", event="e", payload={})
        assert await hooks.run_due() == 1
        assert [headers["webhook-id"] for _, headers, _ in http.sent] == ["d2"]
        # The claim lasts longer than the attempt.
        assert claims == [(id, clock.now, clock.now + 70) for id in ("d1", "d2")]

    async def test_runs_the_attempts_in_tasks_with_no_scheduler(self, server, clock, http):
        hooks = Webhooks(server, clock=clock, id=lambda: "d1", http=http, otel=None)
        hooks.endpoint("crm", url="https://crm.example.com/", secret=SECRET)
        await hooks.send("crm", event="e", payload={})
        await hooks.idle()
        assert (await hooks.get("d1"))["attributes"]["state"] == "delivered"
        hooks.stop()


class TestInbox:
    @pytest.fixture
    def got(self):
        return []

    @pytest.fixture
    def inbox(self, hooks, got):
        async def handle(webhook):
            if webhook["payload"].get("bad"):
                raise RuntimeError("no stock")
            got.append(webhook)

        hooks.source("billing", verify=standard(SECRET), handle=handle)
        return hooks

    async def test_takes_a_webhook_and_runs_the_handler(self, server, inbox, got, clock):
        _, wire, _ = await connect(server, "u1", "webhooks")
        body = '{"type":"invoice.paid","data":{"id":7}}'
        answer = await inbox.receive("billing", signed("evt_1", body, clock.now), body.encode())
        assert answer == (200, {"meta": {"duplicate": False}})
        assert [(g["id"], g["event"], g["payload"]["data"], g["body"]) for g in got] == [
            ("evt_1", "invoice.paid", {"id": 7}, body)
        ]
        delivery = await inbox.get("billing:evt_1")
        assert delivery["attributes"]["direction"] == "in"
        assert (delivery["attributes"]["state"], delivery["attributes"]["attempts"]) == ("delivered", 1)
        assert delivery["attributes"]["url"] is None
        assert states(wire) == ["pending", "delivered"]

    async def test_takes_a_webhook_only_once(self, inbox, got, clock):
        body = '{"type":"invoice.paid"}'
        await inbox.receive("billing", signed("evt_1", body, clock.now), body.encode())
        again = await inbox.receive("billing", signed("evt_1", body, clock.now), body.encode())
        assert again == (200, {"meta": {"duplicate": True}})
        assert len(got) == 1

    async def test_refuses_a_bad_signature_and_an_unknown_source(self, inbox, got, clock):
        body = '{"type":"invoice.paid"}'
        status, answer = await inbox.receive("billing", signed("evt_1", body, clock.now), b"{}")
        assert (status, answer["errors"][0]["title"]) == (401, "Unauthorized")
        assert (await inbox.receive("other", {}, b"{}"))[0] == 404
        assert (await inbox.receive("billing", signed("evt_1", "x", clock.now), b"\xff"))[0] == 400
        assert got == []
        assert await inbox.get("billing:evt_1") is None

    async def test_keeps_a_failed_webhook_and_runs_it_again_on_retry(self, inbox, got, clock):
        body = '{"type":"order","bad":true}'
        answer = await inbox.receive("billing", signed("evt_2", body, clock.now), body.encode())
        assert answer[0] == 200
        failed = (await inbox.get("billing:evt_2"))["attributes"]
        assert (failed["state"], failed["error"]) == ("failed", "no stock")
        inbox.source("billing", verify=standard(SECRET), handle=got.append)
        assert (await inbox.retry("billing:evt_2"))["attributes"]["state"] == "delivered"
        assert len(got) == 1
        await inbox.retry("billing:evt_2")
        assert len(got) == 1

    async def test_runs_the_handler_only_once_for_two_retries_at_the_same_time(self, inbox, got, clock):
        body = '{"type":"order","bad":true}'
        await inbox.receive("billing", signed("evt_2", body, clock.now), body.encode())

        async def handle(webhook):
            got.append(webhook)
            await asyncio.sleep(0)

        inbox.source("billing", verify=standard(SECRET), handle=handle)
        retries = await asyncio.gather(inbox.retry("billing:evt_2"), inbox.retry("billing:evt_2"))
        assert len(got) == 1
        assert [(d["attributes"]["state"], d["attributes"]["attempts"]) for d in retries] == [
            ("delivered", 2),
            ("delivered", 2),
        ]

    def test_refuses_a_source_name_with_a_colon(self, hooks):
        with pytest.raises(ValueError, match="colon"):
            hooks.source("a:b", verify=standard(SECRET), handle=lambda webhook: None)


class TestEndpoint:
    @pytest.fixture
    def app(self, server, make):
        hooks = make(can_manage=lambda user, delivery: user.get("admin") is True, backoff=[])
        hooks.source("billing", verify=standard(SECRET), handle=lambda webhook: None)
        app = DovetailASGI(server, webhooks=hooks)
        app.hooks = hooks
        return app

    async def test_takes_a_webhook_at_the_path_of_its_source(self, app, clock):
        body = '{"type":"invoice.paid"}'
        headers = {key: value for key, value in signed("evt_1", body, clock.now).items()}
        status, answer = await request(app, "POST", "/webhooks/billing", body.encode(), headers)
        assert (status, answer) == (200, {"meta": {"duplicate": False}})
        assert (await request(app, "POST", "/webhooks/billing", b"{}", headers))[0] == 401
        assert (await request(app, "POST", "/webhooks/none", b"{}", headers))[0] == 404
        assert (await request(app, "GET", "/webhooks/billing"))[0] == 405
        assert (await request(app, "POST", "/webhooks/billing/more", b"{}"))[0] == 404

    async def test_refuses_a_body_that_is_too_large(self, server, make):
        hooks = make(max_body=10)
        hooks.source("billing", verify=standard(SECRET), handle=lambda webhook: None)
        app = DovetailASGI(server, webhooks=hooks)
        assert (await request(app, "POST", "/webhooks/billing", b"x" * 11))[0] == 413

    async def test_lets_a_user_of_the_rule_ask_for_one_more_attempt(self, app, http):
        http.answers = [500, 200]
        await app.hooks.send("crm", event="e", payload={})
        await app.hooks.attempt("d1")
        ask = json.dumps({"action": "retry", "id": "d1"}).encode()
        assert (await request(app, "POST", "/webhooks", ask))[0] == 401
        assert (await request(app, "POST", "/webhooks", ask, {"authorization": "Bearer u1"}))[0] == 403
        admin = {"authorization": "Bearer admin"}
        status, answer = await request(app, "POST", "/webhooks", ask, admin)
        assert (status, answer["data"]["attributes"]["state"]) == (200, "delivered")
        assert (await request(app, "POST", "/webhooks", b"{}", admin))[0] == 400
        missing = json.dumps({"action": "retry", "id": "none"}).encode()
        assert (await request(app, "POST", "/webhooks", missing, admin))[0] == 404
        assert (await request(app, "GET", "/webhooks", b"", admin))[0] == 405

    async def test_has_no_route_with_no_webhooks(self, server):
        assert (await request(DovetailASGI(server), "POST", "/webhooks", b"{}"))[0] == 404


class TestOpenTelemetry:
    async def test_sends_in_a_span_that_continues_the_trace(self, make, http):
        otel = Otel("00-aaaa-bbbb-01")
        hooks = make(otel=otel)
        delivery = await hooks.send("crm", event="invoice.paid", payload={})
        assert delivery["attributes"]["traceparent"] == "00-aaaa-bbbb-01"
        await hooks.attempt("d1")
        assert http.sent[0][1]["traceparent"] == "00-aaaa-bbbb-01"
        assert otel.record == [
            ("tracer", "dovetail"),
            (
                "span",
                "webhook send crm",
                ("context", "00-aaaa-bbbb-01"),
                {
                    "dovetail.webhook.id": "d1",
                    "dovetail.webhook.direction": "out",
                    "dovetail.webhook.peer": "crm",
                    "dovetail.webhook.attempt": 1,
                    "dovetail.webhook.event": "invoice.paid",
                },
            ),
            ("attribute", "dovetail.webhook.state", "delivered"),
            ("attribute", "http.response.status_code", 200),
        ]

    async def test_continues_the_trace_of_the_sender_in_the_inbox(self, make, clock):
        otel = Otel()
        hooks = make(otel=otel)
        hooks.source("billing", verify=standard(SECRET), handle=lambda webhook: None)
        body = '{"type":"e"}'
        trace = "00-" + "a" * 32 + "-" + "b" * 16 + "-01"
        headers = {**signed("evt_1", body, clock.now), "traceparent": trace}
        await hooks.receive("billing", headers, body.encode())
        assert otel.record[1][:3] == ("span", "webhook receive billing", ("context", trace))
        assert otel.record[-1] == ("attribute", "dovetail.webhook.state", "delivered")
