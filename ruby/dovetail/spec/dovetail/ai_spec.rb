# frozen_string_literal: true

require "stringio"

RSpec.describe Dovetail::Ai::Responses do
  # A server that keeps each publish. Tokens are user ids.
  class AiServer
    attr_reader :feed, :providers

    USERS = { "u1" => { "id" => "u1" }, "u2" => { "id" => "u2" }, "u3" => { "id" => "u3", "admin" => true } }.freeze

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

    # What each publish says: the seq, the state, and the text ("=") or the delta ("+").
    def sent
      @feed.map do |_room, response|
        a = response["attributes"]
        a["text"].nil? ? [a["seq"], a["state"], "+", a["delta"]] : [a["seq"], a["state"], "=", a["text"]]
      end
    end
  end

  let(:server) { AiServer.new }
  let(:now) { [Time.utc(2026, 12, 11, 9)] }
  let(:ids) { (1..).each }
  let(:options) { {} }
  let(:ai) do
    Dovetail::Ai::Responses.new(server, clock: -> { now[0] }, id: -> { "r#{ids.next}" }, otel: nil, **options)
  end

  def tick(seconds) = now[0] += seconds

  it "has a type, and a room for each response" do
    expect(Dovetail::Ai::TYPE).to eq("ai-response")
    expect(Dovetail::Ai.room("r1")).to eq("ai:r1")
    expect { Dovetail::Ai.room("") }.to raise_error(ArgumentError)
  end

  it "publishes the start of a response to the room of the response" do
    response = ai.start(model: "m1", requester: { "id" => "u1" }, metadata: { chat: "c7" })
    expect(response.id).to eq("r1")
    expect(server.feed).to eq([["ai:r1", {
      "type" => "ai-response", "id" => "r1",
      "attributes" => {
        "state" => "streaming", "seq" => 0, "text" => "", "delta" => nil, "model" => "m1",
        "startedAt" => "2026-12-11T09:00:00.000Z", "finishedAt" => nil, "error" => nil, "stopReason" => nil,
        "usage" => nil, "metadata" => { "chat" => "c7" }, "traceparent" => nil
      },
      "relationships" => { "requester" => { "data" => { "type" => "user", "id" => "u1" } } }
    }]])
  end

  context "with an interval of 50 ms" do
    let(:options) { { throttle: 0.05 } }

    it "sends the new text only, at most one message in each interval, and the whole text at the end" do
      response = ai.start(rooms: %w[chat:7 user:u1])
      response << "Hel"
      response << "lo"
      response << ","
      expect(server.sent.drop(2)).to eq([[1, "streaming", "+", "Hel"], [1, "streaming", "+", "Hel"]])
      tick(0.05r)
      response << " Ana"
      expect(server.sent.drop(4)).to eq([[2, "streaming", "+", "lo, Ana"], [2, "streaming", "+", "lo, Ana"]])
      response << "!"
      response.finish(stop_reason: "end_turn", usage: { input_tokens: 12, output_tokens: 4 })
      expect(server.sent.drop(6)).to eq([[3, "done", "=", "Hello, Ana!"], [3, "done", "=", "Hello, Ana!"]])
      expect(response.resource["attributes"]).to include(
        "state" => "done", "text" => "Hello, Ana!", "finishedAt" => "2026-12-11T09:00:00.050Z",
        "stopReason" => "end_turn", "usage" => { "inputTokens" => 12, "outputTokens" => 4 }
      )
      # A finished response takes no more text.
      response << "?"
      response.fail("late")
      expect(server.sent.size).to eq(8)
    end
  end

  it "keeps the message of an error, and not its backtrace" do
    response = ai.start
    response << "Hel"
    response.fail(RuntimeError.new("The model is busy"))
    expect(server.sent.last).to eq([2, "failed", "=", "Hel"])
    expect(response.resource["attributes"]["error"]).to eq("The model is busy")
  end

  it "stops a response on cancel, and the next text raises Cancelled" do
    response = ai.start
    response << "Hel"
    expect(ai.cancel("r1")).to be(true)
    expect(response).to be_cancelled
    expect(server.sent.last).to eq([2, "cancelled", "=", "Hel"])
    expect { response << "lo" }.to raise_error(Dovetail::Ai::Cancelled)
    expect(ai.cancel("r1")).to be(false)
    expect(ai.cancel("none")).to be(false)
  end

  context "with a time to keep of 60 s" do
    let(:options) { { keep: 60 } }

    it "gives the whole text until now to a member that joins later" do
      response = ai.start(rooms: "chat:7")
      response << "Hel"
      response << "lo"
      expect(server.snapshot_of("chat:7").map { |r| r["attributes"].values_at("seq", "text") }).to eq([[1, "Hel"]])
      expect(server.snapshot_of("chat:8")).to eq([])
      response.finish
      expect(server.snapshot_of("chat:7")[0]["attributes"]).to include("state" => "done", "text" => "Hello")
      tick(59)
      expect(server.snapshot_of("chat:7").size).to eq(1)
      tick(1)
      expect(server.snapshot_of("chat:7")).to eq([])
      ai.stop
      expect(server.providers).to eq([])
    end
  end

  context "with a short limit" do
    let(:options) { { max_length: 5 } }

    it "stops a response that is too long" do
      response = ai.start
      expect { response << "Hello, Ana" }.to raise_error(Dovetail::Ai::Cancelled)
      expect(server.sent.last).to eq([1, "done", "=", "Hello"])
      expect(response.resource["attributes"]["stopReason"]).to eq("max_length")
      expect(response.text).to eq(response.resource["attributes"]["text"])
    end
  end

  describe "#stream" do
    let(:options) { { throttle: 0 } }

    it "runs a block that writes the text, and takes its result" do
      done = ai.stream(model: "m1") do |response|
        response << "Hel"
        response << "lo"
        { stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 1 } }
      end
      expect(done["attributes"]).to include("state" => "done", "text" => "Hello", "seq" => 3,
                                            "stopReason" => "end_turn",
                                            "usage" => { "inputTokens" => 3, "outputTokens" => 1 })
    end

    it "reads the text of an enumerator that the block gives" do
      done = ai.stream { %w[Hel lo].each }
      expect(done["attributes"]).to include("state" => "done", "text" => "Hello")
    end

    it "fails the response when the block raises, and raises the error again" do
      expect do
        ai.stream do |response|
          response << "Hel"
          raise "The model is busy"
        end
      end.to raise_error("The model is busy")
      expect(server.sent.last).to eq([2, "failed", "=", "Hel"])
    end

    it "stops the block after a cancel, and does not raise" do
      read = []
      done = ai.stream do |response|
        %w[a b c d].each do |part|
          read << part
          response << part
          ai.cancel("r1") if part == "b"
        end
      end
      expect(done["attributes"]).to include("state" => "cancelled", "text" => "ab")
      expect(read).to eq(%w[a b c])
    end
  end

  it "stops the response in the process that writes it, at its next message" do
    store = Dovetail::Ai::MemoryStore.new
    writer = described_class.new(server, store: store, throttle: 0, id: -> { "r1" }, otel: nil)
    other = AiServer.new
    web = described_class.new(other, store: store, otel: nil)
    response = writer.start(rooms: "chat:7")
    response << "Hel"
    expect(other.snapshot_of("chat:7")[0]["attributes"]["text"]).to eq("Hel")
    expect(web.cancel("r1")).to be(true)
    expect(response).not_to be_cancelled
    expect { response << "lo" }.to raise_error(Dovetail::Ai::Cancelled)
    expect(server.sent.last).to eq([3, "cancelled", "=", "Hello"])
    expect(other.snapshot_of("chat:7")[0]["attributes"]["state"]).to eq("cancelled")
  end

  context "with OpenTelemetry" do
    # The part of the OpenTelemetry API that the responses use.
    class AiOtel
      Span = Struct.new(:name, :attributes, :parent) do
        def set_attribute(key, value) = attributes[key] = value
      end

      attr_reader :spans

      def initialize = @spans = []
      def propagation = self
      def inject(carrier) = carrier["traceparent"] = "00-aaaa-bbbb-01"
      def extract(carrier) = { from: carrier["traceparent"] }
      def tracer_provider = self
      def tracer(_name, _version = nil) = self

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

    let(:otel) { AiOtel.new }
    let(:ai) do
      described_class.new(server, id: -> { "r#{ids.next}" }, otel: otel, context: otel, provider: "anthropic")
    end

    it "makes a span with the names of the GenAI conventions, and never the text" do
      done = ai.stream(model: "m1") do |response|
        response << "A secret"
        { stop_reason: "end_turn", usage: { input_tokens: 12, output_tokens: 2 } }
      end
      expect(done["attributes"]["traceparent"]).to eq("00-aaaa-bbbb-01")
      expect(otel.spans.map(&:to_a)).to eq([["chat m1", {
        "gen_ai.operation.name" => "chat", "gen_ai.provider.name" => "anthropic",
        "gen_ai.request.model" => "m1", "gen_ai.response.finish_reasons" => ["end_turn"],
        "gen_ai.usage.input_tokens" => 12, "gen_ai.usage.output_tokens" => 2,
        "dovetail.ai.id" => "r1", "dovetail.ai.state" => "done"
      }, nil]])
    end

    it "continues the trace that the code gives, and puts the failed state on the span" do
      expect { ai.stream(traceparent: "00-cccc-dddd-01") { raise "busy" } }.to raise_error("busy")
      expect(otel.spans[0].name).to eq("chat")
      expect(otel.spans[0].parent).to eq(from: "00-cccc-dddd-01")
      expect(otel.spans[0].attributes["dovetail.ai.state"]).to eq("failed")
    end
  end

  describe Dovetail::AiApp do
    let(:app) { described_class.new(ai) }

    def post(token, body)
      env = { "REQUEST_METHOD" => "POST", "PATH_INFO" => "",
              "rack.input" => StringIO.new(body.is_a?(String) ? body : JSON.generate(body)) }
      env["HTTP_AUTHORIZATION"] = "Bearer #{token}" if token
      status, headers, chunks = app.call(env)
      [status, headers, JSON.parse(chunks.join)]
    end

    it "lets the user that asked stop the response" do
      response = ai.start(requester: { "id" => "u1" })
      response << "Hel"
      status, headers, body = post("u1", action: "cancel", id: "r1")
      expect([status, headers["content-type"]]).to eq([200, "application/vnd.api+json"])
      expect(body["data"]["attributes"]).to include("state" => "cancelled", "text" => "Hel")
      expect(response).to be_cancelled
    end

    context "with a rule of the host" do
      let(:options) { { can_cancel: ->(user, _response) { user["admin"] == true } } }

      it "refuses another user, unless the host lets that user cancel" do
        ai.start(requester: { "id" => "u1" })
        expect(post("u2", action: "cancel", id: "r1")[0]).to eq(403)
        expect(post("u3", action: "cancel", id: "r1")[0]).to eq(200)
      end
    end

    it "refuses a request that is not valid" do
      ai.start(requester: { "id" => "u1" })
      ai.start
      expect(post(nil, action: "cancel", id: "r1")[0]).to eq(401)
      expect(post("bad", action: "cancel", id: "r1")[0]).to eq(401)
      expect(post("u1", action: "cancel", id: "r2")[0]).to eq(403)
      expect(post("u1", "{")[0]).to eq(400)
      expect(post("u1", action: "more", id: "r1")[0]).to eq(400)
      expect(post("u1", action: "cancel")[0]).to eq(400)
      expect(post("u1", action: "cancel", id: "none")[0]).to eq(404)
      expect(post("u1", action: "cancel", id: "x" * 5000)[0]).to eq(413)
      expect(app.call("REQUEST_METHOD" => "GET", "PATH_INFO" => "")[0]).to eq(405)
    end
  end
end
