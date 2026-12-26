# frozen_string_literal: true

require "stringio"

RSpec.describe Dovetail::Locks do
  # A server that keeps each publish and each remove. Tokens are user ids.
  class LockServer
    attr_reader :feed, :providers
    attr_accessor :forbidden

    USERS = { "u1" => { "id" => "u1", "name" => "Ana" }, "u2" => { "id" => "u2", "name" => "Ben" } }.freeze

    def initialize
      @feed = []
      @providers = []
      @forbidden = []
    end

    def publish(room, document)
      @feed << [room, Marshal.load(Marshal.dump(document["data"]))]
      "c1"
    end

    def remove(room, ref)
      @feed << [room, :removed, ref]
      "c1"
    end

    def snapshot(&provider)
      @providers << provider
      -> { @providers.delete(provider) }
    end

    def authenticate(token) = USERS[token]
    def allows?(user, room, action) = !@forbidden.include?([user && user["id"], room, action])
    def snapshot_of(room) = @providers.flat_map { |p| p.call(room, nil) || [] }.map { |d| d["data"] }
  end

  let(:server) { LockServer.new }
  let(:start) { Time.utc(2026, 12, 11, 9) }
  let(:time) { [start] }
  let(:options) { {} }
  let(:locks) { Dovetail::Locks::Keeper.new(server, clock: -> { time[0] }, otel: nil, **options) }
  let(:note) { { "type" => "note", "id" => "1" } }
  let(:ana) { LockServer::USERS["u1"] }
  let(:ben) { LockServer::USERS["u2"] }

  def tick(seconds) = time[0] += seconds

  def lock_of(holder, **attributes)
    { "type" => "record-lock", "id" => "note:1",
      "attributes" => { "acquiredAt" => "2026-12-11T09:00:00.000Z", "expiresAt" => "2026-12-11T09:00:30.000Z",
                        "ttl" => 30_000, "holderName" => holder["name"], "traceparent" => nil }
        .merge(attributes.transform_keys(&:to_s)),
      "relationships" => { "holder" => { "data" => { "type" => "user", "id" => holder["id"] } },
                           "target" => { "data" => note } } }
  end

  it "has a type, an id and a room for each record" do
    expect(described_class::TYPE).to eq("record-lock")
    expect(described_class.id(note)).to eq("note:1")
    expect(described_class.room(type: :note, id: 7)).to eq("lock:note:7")
    expect { described_class.room("type" => "note", "id" => "") }.to raise_error(ArgumentError)
  end

  it "gives the lock of a free record, and sends it to the lock room" do
    expect(locks.acquire(note, ana)).to eq(ok: true, lock: lock_of(ana))
    expect(server.feed).to eq([["lock:note:1", lock_of(ana)]])
    expect(locks.get(note)).to eq(lock_of(ana))
    expect(locks.held_by?(note, ana)).to be(true)
    expect(locks.held_by?(note, ben)).to be(false)
  end

  it "refuses a second user, and tells who has the lock" do
    locks.acquire(note, ana)
    tick(10)
    expect(locks.acquire(note, ben)).to eq(ok: false, lock: lock_of(ana, ttl: 20_000))
    expect(server.feed.size).to eq(1)
  end

  it "renews the lock of its holder, and keeps the time of the start" do
    locks.acquire(note, ana)
    tick(10)
    expect(locks.acquire(note, ana)).to eq(ok: true, lock: lock_of(ana, expiresAt: "2026-12-11T09:00:40.000Z"))
    expect(server.feed.size).to eq(2)
  end

  context "with a short time" do
    let(:options) { { ttl: 5 } }

    it "lets the lock end when the holder does not renew it" do
      locks.acquire(note, ana)
      tick(4999/1000r)
      expect(locks.held_by?(note, ana)).to be(true)
      tick(1/1000r)
      expect(locks.get(note)).to be_nil
      result = locks.acquire(note, ben)
      expect(result[:ok]).to be(true)
      expect(result[:lock]["attributes"]["acquiredAt"]).to eq("2026-12-11T09:00:05.000Z")
    end
  end

  it "releases the lock of its holder only, and sends the remove" do
    locks.acquire(note, ana)
    expect(locks.release(note, ben)).to be(false)
    expect(locks.release(note, ana)).to be(true)
    expect(locks.get(note)).to be_nil
    expect(server.feed.last).to eq(["lock:note:1", :removed, { "type" => "record-lock", "id" => "note:1" }])
    expect(locks.release(note, ana)).to be(false)
  end

  it "takes the lock from its holder" do
    locks.acquire(note, ana)
    tick(1)
    taken = lock_of(ben, acquiredAt: "2026-12-11T09:00:01.000Z", expiresAt: "2026-12-11T09:00:31.000Z")
    expect(locks.take_over(note, ben)).to eq(ok: true, lock: taken)
    expect(server.feed.last).to eq(["lock:note:1", taken])
    expect(locks.held_by?(note, ana)).to be(false)
  end

  it "gives the lock to a member that joins the lock room" do
    locks
    expect(server.snapshot_of("lock:note:1")).to eq([])
    locks.acquire(note, ana)
    tick(12)
    expect(server.snapshot_of("lock:note:1")).to eq([lock_of(ana, ttl: 18_000)])
    expect(server.snapshot_of("lock:note:2")).to eq([])
    expect(server.snapshot_of("notes")).to eq([])
    locks.stop
    expect(server.providers).to eq([])
  end

  it "takes users that are objects, and a name from the host" do
    user = Struct.new(:id, :name).new(7, "Cy")
    expect(locks.acquire(note, user)[:lock]["relationships"]["holder"]["data"]).to eq("type" => "user", "id" => "7")
    named = Dovetail::Locks::Keeper.new(server, otel: nil, holder_name: ->(u) { "#{u['name']}!" })
    expect(named.acquire({ type: "note", id: 2 }, ana)[:lock]["attributes"]["holderName"]).to eq("Ana!")
  end

  it "gives one lock to one of many threads" do
    winners = (1..8).map { |n| Thread.new { locks.acquire(note, { "id" => "t#{n}" })[:ok] } }.map(&:value)
    expect(winners.count(true)).to eq(1)
  end

  describe "with OpenTelemetry" do
    let(:spans) { [] }
    let(:otel) do
      log = spans
      span = Class.new do
        define_method(:initialize) { |entry| @entry = entry }
        define_method(:set_attribute) { |key, value| @entry[:attributes][key] = value }
      end
      tracer = Object.new
      tracer.define_singleton_method(:in_span) do |name, attributes: {}, &block|
        entry = { name: name, attributes: attributes.dup }
        log << entry
        block.call(span.new(entry))
      end
      provider = Object.new
      provider.define_singleton_method(:tracer) { |_name| tracer }
      propagation = Object.new
      propagation.define_singleton_method(:inject) { |carrier| carrier["traceparent"] = "00-aaaa-bbbb-01" }
      api = Object.new
      api.define_singleton_method(:tracer_provider) { provider }
      api.define_singleton_method(:propagation) { propagation }
      api
    end
    let(:options) { { otel: otel } }

    it "keeps the trace of the request on the lock, and makes a span for each action" do
      expect(locks.acquire(note, ana)[:lock]["attributes"]["traceparent"]).to eq("00-aaaa-bbbb-01")
      locks.acquire(note, ben)
      locks.release(note, ana)
      expect(spans).to eq([
        { name: "lock acquire", attributes: { "dovetail.lock.id" => "note:1", "dovetail.lock.outcome" => "acquired" } },
        { name: "lock acquire", attributes: { "dovetail.lock.id" => "note:1", "dovetail.lock.outcome" => "locked" } },
        { name: "lock release", attributes: { "dovetail.lock.id" => "note:1", "dovetail.lock.outcome" => "released" } }
      ])
    end
  end

  describe Dovetail::LocksApp do
    let(:app) { described_class.new(locks) }

    def post(token, body)
      env = { "REQUEST_METHOD" => "POST", "PATH_INFO" => "",
              "rack.input" => StringIO.new(body.is_a?(String) ? body : JSON.generate(body)) }
      env["HTTP_AUTHORIZATION"] = "Bearer #{token}" if token
      status, headers, chunks = app.call(env)
      [status, headers, JSON.parse(chunks.join)]
    end

    it "takes, renews and releases a lock for the user of the token" do
      status, headers, body = post("u1", action: "acquire", target: note)
      expect([status, headers["content-type"], body]).to eq([200, "application/vnd.api+json", { "data" => lock_of(ana) }])
      expect(post("u1", action: "acquire", target: note)[0]).to eq(200)
      expect(post("u1", action: "release", target: note).values_at(0, 2)).to eq([200, { "data" => nil }])
      expect(locks.get(note)).to be_nil
    end

    it "answers 409 with the lock when another user has it" do
      post("u1", action: "acquire", target: note)
      status, _headers, body = post("u2", action: "acquire", target: note)
      expect(status).to eq(409)
      expect(body).to eq("errors" => [{ "status" => "409", "code" => "locked", "title" => "Another user has the lock" }],
                         "meta" => { "lock" => lock_of(ana) })
      expect(post("u2", action: "release", target: note)[0]).to eq(409)
    end

    it "refuses a request with no user, and a user that cannot write to the lock room" do
      server.forbidden = [["u2", "lock:note:1", "write"]]
      expect(post(nil, action: "acquire", target: note)[0]).to eq(401)
      expect(post("bad", action: "acquire", target: note)[0]).to eq(401)
      expect(post("u2", action: "acquire", target: note)[0]).to eq(403)
      expect(post("u1", action: "acquire", target: note)[0]).to eq(200)
    end

    it "refuses a request that is not valid" do
      expect(post("u1", "{")[0]).to eq(400)
      expect(post("u1", action: "steal", target: note)[0]).to eq(400)
      expect(post("u1", action: "acquire", target: { type: "note" })[0]).to eq(400)
      expect(post("u1", action: "acquire", target: { type: "a:b", id: "1" })[0]).to eq(400)
      expect(post("u1", action: "acquire", target: note, more: "x" * 5000)[0]).to eq(413)
      expect(app.call("REQUEST_METHOD" => "GET", "PATH_INFO" => "")[0]).to eq(405)
    end

    it "lets a user take the lock over only when the host says so" do
      post("u1", action: "acquire", target: note)
      expect(post("u2", action: "take-over", target: note)[0]).to eq(403)
    end

    context "with a host that lets Ben take over" do
      let(:options) { { can_take_over: ->(user, lock) { user["id"] == "u2" && !lock.nil? } } }

      it "gives the lock to Ben, and refuses the renew of Ana" do
        post("u1", action: "acquire", target: note)
        status, _headers, body = post("u2", action: "take-over", target: note)
        expect(status).to eq(200)
        expect(body["data"]["relationships"]["holder"]["data"]["id"]).to eq("u2")
        expect(post("u1", action: "acquire", target: note)[0]).to eq(409)
      end
    end
  end
end
