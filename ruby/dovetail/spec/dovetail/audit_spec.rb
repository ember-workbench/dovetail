# frozen_string_literal: true

RSpec.describe Dovetail::Audit do
  # A server that keeps each publish.
  class AuditServer
    attr_reader :feed, :providers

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

    def snapshot_of(room) = @providers.flat_map { |p| p.call(room, nil) || [] }.flat_map { |d| d["data"] }
  end

  let(:server) { AuditServer.new }
  let(:now) { Time.utc(2026, 12, 11, 9) }
  let(:ids) { Queue.new.tap { |queue| (1..99).each { |n| queue << n } } }
  let(:store) { Dovetail::Audit::MemoryStore.new }
  let(:options) { {} }
  let(:audit) { Dovetail::Audit::Trail.new(server, clock: -> { now }, id: -> { "e#{ids.pop}" }, otel: nil, store: store, **options) }
  let(:note) { { "type" => "note", "id" => "1" } }
  let(:ana) { { "type" => "user", "id" => "u1" } }

  it "has a type and a room for each record" do
    expect(described_class::TYPE).to eq("audit-event")
    expect(described_class.room(note)).to eq("audit:note:1")
    expect(described_class.room(type: :note, id: 7)).to eq("audit:note:7")
    expect { described_class.room("type" => "note", "id" => "") }.to raise_error(ArgumentError)
  end

  it "makes the same hash as the Node server" do
    event = { "type" => "audit-event", "id" => "e1", "attributes" => {
      "action" => "updated", "at" => "2026-12-11T09:00:00.000Z",
      "changes" => { "title" => ["Plan", "Plan \"B\" é\n/"], "count" => [1, 2.5], "done" => [false, nil] },
      "summary" => "Ana changed the title", "metadata" => { "ip" => "10.0.0.1", "tags" => ["a", { "z" => 1, "a" => 2 }] },
      "seq" => 2, "previousHash" => "abc", "hash" => "", "traceparent" => "00-x-01"
    }, "relationships" => { "actor" => { "data" => ana }, "target" => { "data" => note } } }
    expect(described_class.hash(event)).to eq("807ebcaf2c71480e3b55293078ab17468b5a39c6a0113bc8b5d64aef707bdda3")
  end

  describe Dovetail::Audit::Trail do
    it "records an event and sends it to the audit room of the record" do
      event = audit.record(action: :updated, actor: { type: "user", id: "u1" }, target: { type: :note, id: 1 },
                           changes: { title: ["Plan", "Plan B"] }, summary: "Ana changed the title",
                           metadata: { ip: "10.0.0.1" })
      expect(event).to eq(
        "type" => "audit-event", "id" => "e1",
        "attributes" => {
          "action" => "updated", "at" => "2026-12-11T09:00:00.000Z", "changes" => { "title" => ["Plan", "Plan B"] },
          "summary" => "Ana changed the title", "metadata" => { "ip" => "10.0.0.1" }, "seq" => 1,
          "previousHash" => nil, "hash" => Dovetail::Audit.hash(event), "traceparent" => nil
        },
        "relationships" => { "actor" => { "data" => ana }, "target" => { "data" => note } }
      )
      expect(event["attributes"]["hash"]).to match(/\A[0-9a-f]{64}\z/)
      expect(server.feed).to eq([["audit:note:1", event]])
    end

    it "records an action of the system with no changes, to the rooms of the app" do
      event = audit.record(action: "archived", target: note, rooms: %w[team:7 ops])
      expect(event["relationships"]["actor"]["data"]).to be_nil
      expect(event["attributes"]).to include("changes" => nil, "metadata" => {})
      expect(server.feed.map(&:first)).to eq(%w[team:7 ops])
      audit.record(action: "restored", target: note, rooms: "ops")
      expect(server.feed.last.first).to eq("ops")
    end

    it "makes a chain for each record, also for events from threads" do
      Array.new(8) { |n| Thread.new { audit.record(action: "a#{n}", target: note) } }.each(&:join)
      alone = audit.record(action: "created", target: { "type" => "note", "id" => "2" })
      expect(alone["attributes"]).to include("seq" => 1, "previousHash" => nil)
      expect(audit.verify(note)).to eq(ok: true, count: 8)
      expect(audit.verify(type: "note", id: "none")).to eq(ok: true, count: 0)
    end

    it "makes the event again when another process took its place in the chain" do
      taken = 2
      real = store.method(:append)
      store.define_singleton_method(:append) do |event, rooms|
        if taken.positive?
          taken -= 1
          other = Marshal.load(Marshal.dump(event)).merge("id" => "other#{taken}")
          other["attributes"]["hash"] = Dovetail::Audit.hash(other)
          real.call(other, rooms)
          raise Dovetail::Audit::Conflict
        end
        real.call(event, rooms)
      end
      expect(audit.record(action: "created", target: note)["attributes"]["seq"]).to eq(3)
      expect(audit.verify(note)).to eq(ok: true, count: 3)
      store.define_singleton_method(:append) { |*| raise Dovetail::Audit::Conflict }
      expect { audit.record(action: "updated", target: note) }.to raise_error(Dovetail::Audit::Conflict)
    end

    it "keeps the values of secret fields out of an event" do
      event = audit.record(action: "updated", target: ana,
                           changes: { name: ["Ana", "Ana L"], password_digest: %w[a b], "apiToken" => [nil, "t"] })
      redacted = [Dovetail::Audit::REDACTED] * 2
      expect(event["attributes"]["changes"]).to eq("name" => ["Ana", "Ana L"], "password_digest" => redacted,
                                                   "apiToken" => redacted)
    end

    context "with the names of the secret fields" do
      let(:options) { { redact: [:ssn] } }

      it "redacts only them" do
        event = audit.record(action: "updated", target: note, changes: { ssn: %w[1 2], password: %w[a b] })
        expect(event["attributes"]["changes"]).to eq("ssn" => [Dovetail::Audit::REDACTED] * 2, "password" => %w[a b])
      end
    end

    context "with a proc for the secret fields" do
      let(:options) { { redact: ->(_field) { false } } }

      it "asks the proc" do
        event = audit.record(action: "updated", target: note, changes: { password: %w[a b] })
        expect(event["attributes"]["changes"]).to eq("password" => %w[a b])
      end
    end

    context "with a snapshot of two events" do
      let(:options) { { snapshot: 2 } }

      it "gives the newest events of a room to a member that joins, the oldest first" do
        %w[created updated archived].each { |action| audit.record(action: action, target: note) }
        expect(server.snapshot_of("audit:note:1").map { |e| e["attributes"]["action"] }).to eq(%w[updated archived])
        expect(server.snapshot_of("audit:note:2")).to eq([])
      end
    end

    context "with no snapshot" do
      let(:options) { { snapshot: 0 } }

      it "sends none, and stops" do
        audit.record(action: "created", target: note)
        expect(server.snapshot_of("audit:note:1")).to eq([])
        audit.stop
        expect(server.providers).to eq([])
      end
    end

    it "lists the events of a room in pages, the newest first" do
      %w[a b c d e].each { |action| audit.record(action: action, target: note) }
      actions = ->(**page) { audit.list("audit:note:1", **page).map { |e| e["attributes"]["action"] } }
      expect(actions.call(limit: 2)).to eq(%w[e d])
      expect(actions.call(limit: 2, before: "e4")).to eq(%w[c b])
      expect(actions.call(before: "e1")).to eq([])
      expect(actions.call).to eq(%w[e d c b a])
      expect(actions.call(before: "none")).to eq([])
    end

    context "with OpenTelemetry" do
      let(:otel) do
        propagation = Object.new
        def propagation.inject(carrier) = carrier["traceparent"] = "00-abc-01"
        Struct.new(:propagation).new(propagation)
      end
      let(:options) { { otel: otel } }

      it "keeps the trace of the code that did the action" do
        expect(audit.record(action: "created", target: note)["attributes"]["traceparent"]).to eq("00-abc-01")
        given = audit.record(action: "updated", target: note, traceparent: "00-x-01")
        expect(given["attributes"]["traceparent"]).to eq("00-x-01")
      end
    end

    it "sends the events of a room to a member of a real server that joins later" do
      real = Dovetail::Server.new
      trail = Dovetail::Audit::Trail.new(real, otel: nil)
      trail.record(action: "created", target: note)
      frames = []
      sink = Object.new
      sink.define_singleton_method(:send_text) { |text| frames << JSON.parse(text) }
      sink.define_singleton_method(:close) { |*| nil }
      session = real.connect(sink)
      session.receive(JSON.generate("type" => "hello", "versions" => [1]))
      session.receive(JSON.generate("type" => "join", "id" => "j", "room" => "audit:note:1"))
      feed = frames.find { |frame| frame["type"] == "feed" }
      expect(feed["ops"].first["document"]["data"].map { |e| e["attributes"]["action"] }).to eq(%w[created])
    end
  end

  describe ".verify" do
    let(:chain) do
      %w[created updated archived].each { |action| audit.record(action: action, target: note) }
      store.chain(note)
    end

    it "finds a changed event" do
      chain[1]["attributes"]["changes"] = { "title" => %w[a b] }
      expect(described_class.verify(chain)).to eq(ok: false, count: 3, seq: 2, id: "e2", reason: "hash")
    end

    it "finds a removed event" do
      expect(described_class.verify([chain[0], chain[2]])).to include(ok: false, reason: "order")
    end

    it "finds an event with a wrong link" do
      chain[2]["attributes"]["previousHash"] = chain[0]["attributes"]["hash"]
      chain[2]["attributes"]["hash"] = described_class.hash(chain[2])
      expect(described_class.verify(chain)).to include(ok: false, seq: 3, reason: "link")
    end
  end
end
