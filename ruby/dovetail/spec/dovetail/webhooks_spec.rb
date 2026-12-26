# frozen_string_literal: true

require "stringio"

RSpec.describe Dovetail::Webhooks do
  SECRET = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw"
  START = Time.utc(2026, 12, 11, 9)

  # A server that keeps each publish. Tokens are user ids.
  class WebhookServer
    attr_reader :feed, :providers

    USERS = { "u1" => { "id" => "u1" }, "u3" => { "id" => "u3", "admin" => true } }.freeze

    def initialize
      @feed = []
      @providers = []
    end

    def publish(room, document)
      @feed << [room, Marshal.load(Marshal.dump(document["data"]))]
      "c1"
    end

    def snapshot(&provider)
      @providers << provider
      -> { @providers.delete(provider) }
    end

    def authenticate(token) = USERS[token]
    def snapshot_of(room) = @providers.flat_map { |p| p.call(room, nil) }.map { |d| d["data"] }
    def states = @feed.map { |_room, d| "#{d['attributes']['state']}:#{d['attributes']['attempts']}" }
    def last = @feed.last[1]["attributes"]
  end

  let(:server) { WebhookServer.new }
  let(:now) { [START] }
  let(:ids) { (1..).each }
  let(:requests) { [] }
  # The answers of the receiver, the next one first: a status, or an error. Default 200.
  let(:answers) { [] }
  # The attempts that the hub asked for: the id and the time.
  let(:scheduled) { [] }
  let(:http) do
    lambda do |url, headers, body, _timeout|
      requests << { url: url, headers: headers, body: body }
      result = answers.shift || 200
      result.is_a?(Exception) ? raise(result) : result
    end
  end
  let(:options) { {} }
  let(:hub) do
    Dovetail::Webhooks::Hub.new(server, clock: -> { now[0] }, id: -> { "d#{ids.next}" }, http: http,
                                        scheduler: ->(id, at) { scheduled << [id, at] }, otel: nil, **options)
                           .tap { |hub| hub.endpoint("crm", url: "https://crm.example.com/hooks?token=abc", secret: SECRET) }
  end

  def tick(seconds) = now[0] += seconds

  # Runs the attempts that are due, as the scheduler of an app does.
  def run_due
    due, later = scheduled.partition { |_id, at| at <= now[0] }
    scheduled.replace(later)
    due.each { |id, _at| hub.attempt(id) }
  end

  def signed(id, body, at: START, secret: SECRET)
    { "webhook-id" => id, "webhook-timestamp" => at.to_i.to_s,
      "webhook-signature" => Dovetail::Webhooks::Signature.sign(secret: secret, id: id, timestamp: at.to_i, body: body) }
  end

  describe Dovetail::Webhooks::Signature do
    it "makes the signature of the Standard Webhooks specification" do
      signature = described_class.sign(secret: SECRET, id: "msg_p5jXN8AQM9LWM0D4loKWxJek", timestamp: 1_614_265_330,
                                       body: '{"test": 2432232314}')
      expect(signature).to eq("v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=")
    end

    it "accepts a signed request, and refuses a changed, an old and an incomplete one" do
      verify = described_class.standard(SECRET)
      body = '{"type":"invoice.paid"}'
      headers = { "webhook-id" => "m1", "webhook-timestamp" => START.to_i.to_s }
      headers["webhook-signature"] = "v1,AAAA #{described_class.sign(secret: SECRET, id: 'm1', timestamp: START.to_i,
                                                                    body: body)}"
      expect(verify.call(headers, body, START)).to eq(id: "m1", event: "invoice.paid")
      expect(verify.call(headers, "#{body} ", START)).to be_nil
      expect(verify.call(headers, body, START + 301)).to be_nil
      expect(verify.call(headers, body, START - 301)).to be_nil
      expect(described_class.standard(SECRET, tolerance: 3600).call(headers, body, START + 301)).not_to be_nil
      expect(described_class.standard("whsec_AAAA").call(headers, body, START)).to be_nil
      expect(verify.call(headers.except("webhook-id"), body, START)).to be_nil
    end

    it "checks the signature of GitHub" do
      body = '{"action":"opened"}'
      headers = { "x-hub-signature-256" => "sha256=#{OpenSSL::HMAC.hexdigest('SHA256', 's3cret', body)}",
                  "x-github-delivery" => "gh-1", "x-github-event" => "pull_request" }
      verify = described_class.github("s3cret")
      expect(verify.call(headers, body, START)).to eq(id: "gh-1", event: "pull_request")
      expect(verify.call(headers, "#{body} ", START)).to be_nil
      expect(verify.call(headers.except("x-github-delivery"), body, START)).to be_nil
    end

    it "checks the signature of Stripe" do
      body = '{"id":"evt_1","type":"invoice.paid"}'
      mac = OpenSSL::HMAC.hexdigest("SHA256", "whsec_test", "#{START.to_i}.#{body}")
      headers = { "stripe-signature" => "t=#{START.to_i},v1=#{mac},v0=old" }
      verify = described_class.stripe("whsec_test")
      expect(verify.call(headers, body, START)).to eq(id: "evt_1", event: "invoice.paid")
      expect(verify.call(headers, body, START + 301)).to be_nil
      expect(verify.call(headers, body.sub("evt_1", "evt_2"), START)).to be_nil
      expect(verify.call({ "stripe-signature" => "v1=abc" }, body, START)).to be_nil
    end
  end

  describe "the outbox" do
    it "publishes a delivery, signs the request and marks it delivered" do
      delivery = hub.deliver("crm", event: "invoice.paid", payload: { id: 7 })
      expect(delivery).to eq(
        "type" => "webhook-delivery", "id" => "d1",
        "attributes" => {
          "direction" => "out", "state" => "pending", "event" => "invoice.paid", "peer" => "crm",
          "url" => "https://crm.example.com/hooks", "attempts" => 0, "maxAttempts" => 6, "status" => nil,
          "error" => nil, "createdAt" => "2026-12-11T09:00:00.000Z", "nextAttemptAt" => nil, "finishedAt" => nil,
          "durationMs" => nil, "traceparent" => nil
        }
      )
      expect(scheduled).to eq([["d1", START]])
      run_due
      expect(requests.size).to eq(1)
      request = requests[0]
      expect(request[:url]).to eq("https://crm.example.com/hooks?token=abc")
      expect(JSON.parse(request[:body])).to eq("type" => "invoice.paid", "timestamp" => "2026-12-11T09:00:00.000Z",
                                               "data" => { "id" => 7 })
      # The receiver checks the request with the verifier of the inbox.
      verify = described_class::Signature.standard(SECRET)
      expect(verify.call(request[:headers], request[:body], now[0])).to eq(id: "d1", event: "invoice.paid")
      expect(server.feed.map(&:first)).to eq(%w[webhooks webhooks])
      expect(server.last).to include("state" => "delivered", "attempts" => 1, "status" => 200, "error" => nil,
                                     "finishedAt" => "2026-12-11T09:00:00.000Z")
      # The body and the secret are not in the feed.
      expect(JSON.generate(server.feed)).not_to match(/token=abc|whsec_|"data"/)
    end

    context "with two waits" do
      let(:options) { { backoff: [5, 30] } }

      it "tries again after each failure, with a longer wait, and then fails" do
        answers.push(500, IOError.new("The socket closed"), 503)
        hub.deliver("crm", event: "invoice.paid", payload: {})
        run_due
        expect(server.states).to eq(%w[pending:0 retrying:1])
        expect(server.last).to include("status" => 500, "error" => "HTTP 500", "maxAttempts" => 3,
                                       "nextAttemptAt" => "2026-12-11T09:00:05.000Z", "finishedAt" => nil)
        expect(scheduled).to eq([["d1", START + 5]])
        tick(4)
        run_due
        expect(requests.size).to eq(1)
        tick(1)
        run_due
        expect(server.last).to include("state" => "retrying", "attempts" => 2, "status" => nil,
                                       "error" => "The socket closed",
                                       "nextAttemptAt" => "2026-12-11T09:00:35.000Z")
        tick(30)
        run_due
        expect(server.states).to eq(%w[pending:0 retrying:1 retrying:2 failed:3])
        expect(server.last).to include("error" => "HTTP 503", "nextAttemptAt" => nil,
                                       "finishedAt" => "2026-12-11T09:00:35.000Z")
        expect(scheduled).to be_empty
        expect(requests.map { |r| r[:headers]["webhook-id"] }).to eq(%w[d1 d1 d1])
        expect(requests.map { |r| r[:headers]["webhook-timestamp"] }.uniq.size).to eq(3)
        # An attempt that comes too late, as a job that runs twice, does nothing.
        hub.attempt("d1")
        expect(requests.size).to eq(3)
      end
    end

    context "with no more attempt" do
      let(:options) { { backoff: [] } }

      it "sends a delivery again when a person asks" do
        answers.push(500)
        hub.deliver("crm", event: "ping", payload: nil)
        run_due
        expect(server.states).to eq(%w[pending:0 failed:1])
        again = hub.retry("d1")
        expect(again["attributes"]).to include("state" => "delivered", "attempts" => 2, "error" => nil)
        expect(requests.size).to eq(2)
        expect(hub.retry("none")).to be_nil
      end

      it "does not send to a URL that is not allowed" do
        hub.endpoint("inside", url: "http://10.0.0.5/hooks", secret: "s")
        hub.deliver("inside", event: "ping", payload: nil)
        hub.deliver("nowhere", event: "ping", payload: nil)
        run_due
        expect(requests).to be_empty
        failed = server.feed.map(&:last).select { |d| d["attributes"]["state"] == "failed" }
        expect(failed.map { |d| d["attributes"]["error"] }).to contain_exactly(
          "The URL is not allowed", "There is no endpoint with this name"
        )
      end
    end

    context "with endpoints of the app" do
      let(:options) do
        { endpoints: ->(name) { { url: "https://seven.example.com/in", secret: "s" } if name == "customer:7" } }
      end

      it "asks the app for an endpoint that it does not know" do
        delivery = hub.deliver("customer:7", event: "ping", payload: nil)
        run_due
        expect(delivery["attributes"]["url"]).to eq("https://seven.example.com/in")
        expect(requests.map { |r| r[:url] }).to eq(["https://seven.example.com/in"])
      end
    end

    it "refuses a second delivery with the same id" do
      hub.deliver("crm", id: "x1", event: "ping", payload: nil)
      expect { hub.deliver("crm", id: "x1", event: "ping", payload: nil) }.to raise_error(ArgumentError, /x1/)
    end

    it "starts the attempts that are due after a restart" do
      store = described_class::MemoryStore.new
      first = described_class::Hub.new(server, store: store, clock: -> { now[0] }, id: -> { "d1" }, http: http,
                                               scheduler: ->(*) {}, backoff: [5], otel: nil)
      first.endpoint("crm", url: "https://crm.example.com/hooks", secret: SECRET)
      answers.push(500)
      first.deliver("crm", event: "ping", payload: nil)
      first.attempt("d1")
      first.stop
      # The process stops. A new one has the same store.
      second = described_class::Hub.new(server, store: store, clock: -> { now[0] }, http: http,
                                                scheduler: ->(id, _at) { second.attempt(id) }, otel: nil)
      second.endpoint("crm", url: "https://crm.example.com/hooks", secret: SECRET)
      tick(4)
      expect(second.resume).to eq(0)
      tick(1)
      expect(second.resume).to eq(1)
      expect(second.get("d1")["attributes"]).to include("state" => "delivered", "attempts" => 2)
    end

    it "lets only an https URL with a public host name through" do
      ok = ->(url) { described_class.public_https?(URI.parse(url)) }
      expect(ok.call("https://hooks.example.com/in")).to be(true)
      %w[http://hooks.example.com/in https://localhost/in https://app.localhost/in https://printer.local/in
         https://db.internal/in https://intranet/in https://127.0.0.1/in https://10.0.0.5/in
         https://169.254.169.254/latest https://[::1]/in https://2130706433/in].each do |url|
        expect(ok.call(url)).to be(false), url
      end
    end
  end

  describe "the inbox" do
    let(:handled) { [] }
    let(:failure) { [nil] }
    let(:body) { '{"type":"invoice.paid","data":{"id":7}}' }

    before do
      hub.source("billing", verify: described_class::Signature.standard(SECRET)) do |webhook|
        handled << webhook
        raise failure[0] if failure[0]
      end
    end

    it "checks the signature, gives the webhook to the handler and publishes it" do
      status, answer = hub.receive("billing", headers: signed("evt_1", body), body: body)
      expect([status, answer]).to eq([200, { "meta" => { "duplicate" => false } }])
      expect(handled.size).to eq(1)
      expect(handled[0]).to include(id: "evt_1", event: "invoice.paid", body: body,
                                    payload: { "type" => "invoice.paid", "data" => { "id" => 7 } })
      expect(server.states).to eq(%w[pending:0 delivered:1])
      expect(server.feed.last[1]["id"]).to eq("billing:evt_1")
      expect(server.last).to include("direction" => "in", "peer" => "billing", "event" => "invoice.paid", "url" => nil)
      expect(JSON.generate(server.feed)).not_to include('"data"')
    end

    it "reads the headers in each letter case" do
      headers = signed("evt_1", body).transform_keys(&:upcase)
      expect(hub.receive("billing", headers: headers, body: body)[0]).to eq(200)
    end

    it "takes a webhook with the same id only once" do
      hub.receive("billing", headers: signed("evt_1", body), body: body)
      status, answer = hub.receive("billing", headers: signed("evt_1", body), body: body)
      expect([status, answer]).to eq([200, { "meta" => { "duplicate" => true } }])
      expect(handled.size).to eq(1)
      expect(server.feed.size).to eq(2)
    end

    it "refuses a bad signature, and keeps nothing" do
      forged = signed("evt_1", body, secret: "whsec_AAAA")
      expect(hub.receive("billing", headers: forged, body: body)[0]).to eq(401)
      old = signed("evt_2", body, at: START - 301)
      expect(hub.receive("billing", headers: old, body: body)[0]).to eq(401)
      expect(handled).to be_empty
      expect(server.feed).to be_empty
    end

    it "refuses an unknown source, and a name with a colon" do
      expect(hub.receive("other", headers: signed("e", body), body: body)[0]).to eq(404)
      expect { hub.source("a:b", verify: ->(*) {}) { nil } }.to raise_error(ArgumentError)
    end

    it "answers 200 when the handler fails, and runs the handler again on a retry" do
      failure[0] = "The invoice is not there"
      expect(hub.receive("billing", headers: signed("evt_1", body), body: body)[0]).to eq(200)
      expect(server.last).to include("state" => "failed", "error" => "The invoice is not there", "attempts" => 1)
      failure[0] = nil
      again = hub.retry("billing:evt_1")
      expect(again["attributes"]).to include("state" => "delivered", "error" => nil, "attempts" => 2)
      expect(handled.map { |webhook| webhook[:id] }).to eq(%w[evt_1 evt_1])
      hub.retry("billing:evt_1")
      expect(handled.size).to eq(2)
    end

    context "with a limit of two and one minute" do
      let(:options) { { limit: 2, keep: 60 } }

      it "gives the newest deliveries of a room to a member that joins later" do
        hub.receive("billing", headers: signed("evt_1", body), body: body)
        hub.deliver("crm", event: "ping", payload: nil)
        hub.deliver("crm", event: "pong", payload: nil, rooms: "team:7")
        hub.deliver("crm", event: "last", payload: nil)
        run_due
        expect(server.snapshot_of("webhooks").map { |d| d["id"] }).to eq(%w[d1 d3])
        expect(server.snapshot_of("team:7").map { |d| d["id"] }).to eq(%w[d2])
        tick(60)
        expect(server.snapshot_of("webhooks")).to be_empty
      end
    end
  end

  describe "OpenTelemetry" do
    class WebhookOtel
      Span = Struct.new(:name, :attributes, :parent) do
        def set_attribute(key, value) = attributes[key] = value
      end

      attr_reader :spans

      def initialize
        @spans = []
        @current = nil
      end

      def tracer_provider = self
      def tracer(_name) = self
      def propagation = self
      def inject(carrier) = carrier["traceparent"] = "00-aaaa-bbbb-01"
      def extract(carrier) = { from: carrier["traceparent"] }

      def with_current(context)
        @current = context
        yield
      ensure
        @current = nil
      end

      def in_span(name, attributes: {})
        span = Span.new(name, attributes.dup, @current)
        @spans << span
        yield span
      end
    end

    let(:otel) { WebhookOtel.new }
    let(:options) { { otel: otel, context: otel, backoff: [] } }

    it "makes a span for each attempt, and sends the trace to the receiver" do
      answers.push(500)
      delivery = hub.deliver("crm", event: "invoice.paid", payload: { secret: 1 })
      run_due
      expect(delivery["attributes"]["traceparent"]).to eq("00-aaaa-bbbb-01")
      expect(requests[0][:headers]["traceparent"]).to eq("00-aaaa-bbbb-01")
      expect(otel.spans.map(&:to_a)).to eq([["webhook send crm", {
        "dovetail.webhook.id" => "d1", "dovetail.webhook.direction" => "out", "dovetail.webhook.peer" => "crm",
        "dovetail.webhook.attempt" => 1, "dovetail.webhook.event" => "invoice.paid",
        "dovetail.webhook.state" => "failed", "http.response.status_code" => 500
      }, { from: "00-aaaa-bbbb-01" }]])
    end

    it "continues the trace of an inbox request in the span of the handler" do
      hub.source("billing", verify: described_class::Signature.standard(SECRET)) { nil }
      trace = "00-#{'a' * 32}-#{'b' * 16}-01"
      hub.receive("billing", headers: signed("evt_1", "{}").merge("traceparent" => trace), body: "{}")
      expect(otel.spans.map { |s| [s.name, s.parent, s.attributes["dovetail.webhook.state"]] }).to eq(
        [["webhook receive billing", { from: trace }, "delivered"]]
      )
    end
  end

  describe Dovetail::WebhooksApp do
    let(:options) { { backoff: [], can_manage: ->(user, _delivery) { user["admin"] == true } } }
    let(:app) { described_class.new(-> { hub }) }
    let(:body) { '{"type":"invoice.paid"}' }

    def call(path, body, headers = {}, verb = "POST")
      env = { "REQUEST_METHOD" => verb, "PATH_INFO" => path,
              "rack.input" => StringIO.new(body.is_a?(String) ? body : JSON.generate(body)) }
      headers.each { |name, value| env["HTTP_#{name.upcase.tr('-', '_')}"] = value }
      status, response_headers, chunks = app.call(env)
      [status, response_headers, JSON.parse(chunks.join)]
    end

    it "takes the webhook of a source at the path of its name" do
      handled = []
      hub.source("billing", verify: Dovetail::Webhooks::Signature.standard(SECRET)) { |webhook| handled << webhook }
      status, headers, answer = call("/billing", body, signed("evt_1", body))
      expect([status, headers["content-type"]]).to eq([200, "application/vnd.api+json"])
      expect(answer).to eq("meta" => { "duplicate" => false })
      expect(handled.size).to eq(1)
      expect(call("/billing", body, signed("evt_2", body).merge("webhook-signature" => "v1,AAAA"))[0]).to eq(401)
      expect(call("/other", body, signed("evt_3", body))[0]).to eq(404)
      expect(call("/billing", body, {}, "GET")[0]).to eq(405)
      expect(call("/billing/more", body, signed("evt_4", body))[0]).to eq(404)
    end

    it "lets only a user of the rule ask for one more attempt" do
      answers.push(500)
      hub.deliver("crm", event: "ping", payload: nil)
      run_due
      expect(call("", { action: "retry", id: "d1" }, { "authorization" => "Bearer u1" })[0]).to eq(403)
      status, _headers, answer = call("", { action: "retry", id: "d1" }, { "authorization" => "Bearer u3" })
      expect(status).to eq(200)
      expect(answer["data"]["attributes"]).to include("state" => "delivered", "attempts" => 2)
    end

    it "refuses a request that is not valid" do
      hub.deliver("crm", event: "ping", payload: nil)
      auth = { "authorization" => "Bearer u3" }
      expect(call("", { action: "retry", id: "d1" })[0]).to eq(401)
      expect(call("", { action: "retry", id: "d1" }, { "authorization" => "Bearer bad" })[0]).to eq(401)
      expect(call("", "{", auth)[0]).to eq(400)
      expect(call("", "", auth)[0]).to eq(400)
      # The signature of an empty body is wrong. The endpoint answers, and does not raise.
      expect(call("crm", "")[0]).to be_between(400, 499)
      expect(call("", { action: "delete", id: "d1" }, auth)[0]).to eq(400)
      expect(call("", { action: "retry" }, auth)[0]).to eq(400)
      expect(call("", { action: "retry", id: "none" }, auth)[0]).to eq(404)
      expect(call("", { action: "retry", id: "x" * 5000 }, auth)[0]).to eq(413)
      expect(call("", {}, auth, "GET")[0]).to eq(405)
    end
  end
end
