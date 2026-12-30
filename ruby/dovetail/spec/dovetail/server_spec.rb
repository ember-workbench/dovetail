# frozen_string_literal: true

require "json"

RSpec.describe Dovetail::Server do
  # A wire in memory: it keeps each frame that the server sends.
  class Wire
    attr_reader :frames, :closed

    def initialize = @frames = []
    def send_text(text) = @frames << JSON.parse(text)
    def close(code, reason) = @closed = [code, reason]
    def next = @frames.shift
  end

  let(:server) do
    # The time 0, so the cursors of a new room start at c1.
    described_class.new(authenticate: ->(token) { token == "bad" ? nil : { "id" => token || "anonymous" } },
                        feed_log: Dovetail::MemoryFeedLog.new(clock: -> { Time.at(0) }), on_warning: ->(_message) {})
  end

  def client(token = nil, room = nil)
    wire = Wire.new
    session = server.connect(wire)
    hello = { "type" => "hello", "versions" => [1] }
    hello["token"] = token || "guest"
    session.receive(JSON.generate(hello))
    welcome = wire.next
    if room
      session.receive(JSON.generate({ "type" => "join", "id" => "j", "room" => room }))
      wire.next
    end
    [session, wire, welcome]
  end

  def send(session, message) = session.receive(JSON.generate(message))

  note = ->(title) { { "op" => "upsert", "document" => { "data" => { "type" => "note", "id" => "1", "attributes" => { "title" => title } } } } }

  describe "hello" do
    it "answers with welcome, the version, a session and the user" do
      _, _, welcome = client("u1")
      expect(welcome).to include("type" => "welcome", "version" => 1, "user" => { "id" => "u1" })
      expect(welcome["session"]).to match(/\As-/)
    end

    it "refuses a bad token, does not show it, and closes" do
      _, wire, error = client("bad")
      expect(error).to include("type" => "error", "code" => "unauthorized")
      expect(error.to_s).not_to include("bad")
      expect(wire.closed.first).to eq(1008)
    end

    it "refuses a missing or blank token before it calls authenticate" do
      calls = []
      s = described_class.new(authenticate: ->(token) { calls << token and { "id" => "u1" } })
      [nil, "", "   "].each do |token|
        wire = Wire.new
        hello = { "type" => "hello", "versions" => [1] }
        hello["token"] = token unless token.nil?
        send(s.connect(wire), hello)
        expect(wire.next).to include("code" => "unauthorized")
        expect(wire.closed.first).to eq(1008)
      end
      expect(s.authenticate(nil)).to be_nil
      expect(s.authenticate(" ")).to be_nil
      expect(calls).to eq([])
    end

    it "gives a missing token to authenticate with allow_anonymous" do
      s = described_class.new(authenticate: ->(token) { { "id" => token || "anonymous" } }, allow_anonymous: true)
      wire = Wire.new
      send(s.connect(wire), { "type" => "hello", "versions" => [1] })
      expect(wire.next).to include("type" => "welcome", "user" => { "id" => "anonymous" })
    end

    it "answers a frame with bytes that are not UTF-8 with an error, and does not raise (S11)" do
      _, wire, = client("u1")
      session = server.connect(wire)
      expect { session.receive("{\"type\":\"hello\",\"versions\":[1],\"token\":\"\xff\"}".b.force_encoding("UTF-8")) }.not_to raise_error
      expect(wire.frames.last).to include("type" => "error", "code" => "invalid-message")
    end

    it "refuses a hello with no common version" do
      wire = Wire.new
      send(server.connect(wire), { "type" => "hello", "versions" => [99] })
      expect(wire.next).to include("code" => "unsupported-version")
    end

    it "needs hello first, and answers a frame that is not valid" do
      wire = Wire.new
      session = server.connect(wire)
      send(session, { "type" => "ping", "id" => "p1" })
      expect(wire.next).to include("ref" => "p1", "code" => "invalid-message")
      session.receive("{nope")
      expect(wire.next).to include("code" => "invalid-message")
    end
  end

  describe "rooms and the store feed" do
    it "acks a write with the cursor, and feeds the other members only" do
      a, wa, = client(nil, "note:1")
      _, wb, = client(nil, "note:1")
      send(a, { "type" => "write", "id" => "w1", "room" => "note:1", "op" => note.call("Plan") })
      expect(wa.next).to eq("type" => "ack", "ref" => "w1", "cursor" => "c1")
      expect(wb.next).to eq("type" => "feed", "room" => "note:1", "cursor" => "c1", "ops" => [note.call("Plan")])
      expect(wa.frames).to be_empty
    end

    it "refuses a write to a room that is not joined, and a forbidden join" do
      s = described_class.new(authorize: ->(_user, room, _action) { room != "secret" })
      wire = Wire.new
      session = s.connect(wire)
      send(session, { "type" => "hello", "versions" => [1] })
      wire.next
      send(session, { "type" => "write", "id" => "w1", "room" => "x", "op" => note.call("a") })
      expect(wire.next).to include("ref" => "w1", "code" => "not-joined")
      send(session, { "type" => "join", "id" => "j1", "room" => "secret" })
      expect(wire.next).to include("ref" => "j1", "code" => "forbidden")
    end

    it "lets a room guard decide a room before the authorize hook" do
      asked = []
      s = described_class.new(authenticate: ->(token) { { "id" => token } },
                              authorize: ->(_user, room, _action) { asked << room and true })
      stop = s.guard do |user, room, action|
        next nil unless room.start_with?("desk:")

        action == "join" && user && user["id"] == "agent"
      end
      expect(s.allows?({ "id" => "agent" }, "desk:1", "join")).to be(true)
      expect(s.allows?({ "id" => "agent" }, "desk:1", "write")).to be(false)
      expect(s.allows?({ "id" => "u1" }, "desk:1", "join")).to be(false)
      expect(asked).to be_empty
      expect(s.allows?({ "id" => "u1" }, "note:1", "join")).to be(true)
      expect(asked).to eq(["note:1"])
      expect(s.allows?({ "id" => "agent" }, "user:u2", "join")).to be(false)
      wire = Wire.new
      session = s.connect(wire)
      send(session, { "type" => "hello", "versions" => [1], "token" => "u1" })
      wire.next
      send(session, { "type" => "join", "id" => "j1", "room" => "desk:1" })
      expect(wire.next).to include("ref" => "j1", "code" => "forbidden")
      stop.call
      expect(s.allows?({ "id" => "u1" }, "desk:1", "join")).to be(true)
    end

    it "lets a room guard refuse a room when the host has no authorize hook" do
      s = described_class.new
      s.guard { |_user, room, _action| room == "desk" ? false : nil }
      expect(s.allows?(nil, "desk", "join")).to be(false)
      expect(s.allows?(nil, "note:1", "join")).to be(true)
    end

    it "lets a user join only the own per-user room" do
      a, wa, = client("u1")
      send(a, { "type" => "join", "id" => "j1", "room" => "user:u2" })
      expect(wa.next).to include("code" => "forbidden")
      send(a, { "type" => "join", "id" => "j2", "room" => "user:u1" })
      expect(wa.next).to include("type" => "ack")
    end

    it "sends the reject of handle_write, and acks with its document" do
      document = { "data" => { "type" => "note", "id" => "1", "attributes" => { "title" => "S" } } }
      s = described_class.new(feed_log: Dovetail::MemoryFeedLog.new(clock: -> { Time.at(0) }), handle_write: lambda { |write|
        if write[:op]["document"]["data"]["attributes"]["title"].empty?
          { ok: false, status: 422, errors: [{ "title" => "Invalid" }] }
        else
          { ok: true, document: document }
        end
      })
      wire = Wire.new
      session = s.connect(wire)
      send(session, { "type" => "hello", "versions" => [1] })
      send(session, { "type" => "join", "id" => "j", "room" => "n" })
      wire.frames.clear
      send(session, { "type" => "write", "id" => "w1", "room" => "n", "op" => note.call("") })
      expect(wire.next).to eq("type" => "reject", "ref" => "w1", "status" => 422, "errors" => [{ "title" => "Invalid" }])
      send(session, { "type" => "write", "id" => "w2", "room" => "n", "op" => note.call("x") })
      expect(wire.next).to eq("type" => "ack", "ref" => "w2", "cursor" => "c1", "document" => document)
    end

    it "answers an exception of a hook with a safe internal error" do
      errors = []
      s = described_class.new(handle_write: ->(_w) { raise "db password hunter2" }, on_error: ->(e) { errors << e })
      wire = Wire.new
      session = s.connect(wire)
      send(session, { "type" => "hello", "versions" => [1] })
      send(session, { "type" => "join", "id" => "j", "room" => "n" })
      wire.frames.clear
      send(session, { "type" => "write", "id" => "w1", "room" => "n", "op" => note.call("x") })
      error = wire.next
      expect(error).to include("ref" => "w1", "code" => "internal")
      expect(error.to_s).not_to include("hunter2")
      expect(errors.size).to eq(1)
    end

    it "publishes host changes, and replays the feed after since" do
      a, wa, = client(nil, "note:1")
      expect(server.publish("note:1", note.call("One")["document"])).to eq("c1")
      expect(server.remove("note:1", { "type" => "note", "id" => "2" })).to eq("c2")
      expect(wa.next).to include("cursor" => "c1")
      expect(wa.next).to include("cursor" => "c2")
      send(a, { "type" => "join", "id" => "j2", "room" => "note:1", "since" => "c1" })
      expect(wa.next).to eq("type" => "ack", "ref" => "j2", "cursor" => "c2")
      expect(wa.next).to include("type" => "feed", "cursor" => "c2", "ops" => [{ "op" => "delete", "ref" => { "type" => "note", "id" => "2" } }])
    end

    it "sends the snapshot of a room after the ack of a join with no since" do
      seen = []
      stop = server.snapshot do |room, user|
        seen << [room, user && user["id"]]
        room == "job:1" ? %w[a b c].map { |id| { "data" => { "type" => "job", "id" => id } } } : []
      end
      server.snapshot { |room, _user| room == "job:1" ? [{ "data" => { "type" => "job", "id" => "d" } }] : nil }
      server.publish("job:1", { "data" => { "type" => "job", "id" => "a" } })
      a, wa, = client("u1")
      send(a, { "type" => "join", "id" => "j1", "room" => "job:1" })
      expect(wa.next).to eq("type" => "ack", "ref" => "j1", "cursor" => "c1")
      feed = wa.next
      expect(feed).to include("type" => "feed", "room" => "job:1", "cursor" => "c1")
      expect(feed["ops"].map { |op| op["document"]["data"]["id"] }).to eq(%w[a b c d])
      expect(seen).to eq([["job:1", "u1"]])
      # A room with no snapshot gets no feed.
      send(a, { "type" => "join", "id" => "j2", "room" => "note:1" })
      expect(wa.next).to include("ref" => "j2")
      expect(wa.next).to be_nil
      # A provider that is removed gives nothing more.
      stop.call
      send(a, { "type" => "join", "id" => "j3", "room" => "job:1" })
      wa.next
      expect(wa.next["ops"].map { |op| op["document"]["data"]["id"] }).to eq(%w[d])
    end

    it "sends a change that comes during the snapshot read after the snapshot" do
      server.snapshot do |room, _user|
        next [] unless room == "lock:1"

        # The provider read the lock, and then the lock ended before the snapshot went out.
        server.remove("lock:1", { "type" => "lock", "id" => "a" })
        [{ "data" => { "type" => "lock", "id" => "a" } }]
      end
      a, wa, = client("u1")
      send(a, { "type" => "join", "id" => "j1", "room" => "lock:1" })
      expect(wa.next).to include("type" => "ack", "ref" => "j1")
      # The old state first, then the change: the member ends with the newest state.
      expect(wa.next["ops"].map { |op| op["op"] }).to eq(%w[upsert])
      expect(wa.next["ops"].map { |op| op["op"] }).to eq(%w[delete])
      # A later change goes out at once.
      server.publish("lock:1", { "data" => { "type" => "lock", "id" => "c" } })
      expect(wa.next["ops"].map { |op| op["op"] }).to eq(%w[upsert])
    end

    it "sends the snapshot in chunks of max_ops" do
      small = described_class.new(limits: { max_ops: 2 }, on_warning: ->(_message) {})
      small.snapshot { |_room, _user| %w[a b c].map { |id| { "data" => { "type" => "job", "id" => id } } } }
      wire = Wire.new
      session = small.connect(wire)
      session.receive(JSON.generate({ "type" => "hello", "versions" => [1] }))
      session.receive(JSON.generate({ "type" => "join", "id" => "j", "room" => "job:1" }))
      wire.next
      wire.next
      expect([wire.next, wire.next].map { |feed| feed["ops"].size }).to eq([2, 1])
    end

    it "sends the snapshot after a reset, and not after a replay" do
      server.snapshot { |_room, _user| [{ "data" => { "type" => "job", "id" => "a" } }] }
      a, wa, = client(nil, "job:1")
      expect(wa.next).to include("type" => "feed", "cursor" => "c0")
      server.publish("job:1", { "data" => { "type" => "job", "id" => "b" } })
      wa.next
      send(a, { "type" => "join", "id" => "j2", "room" => "job:1", "since" => "c1" })
      expect(wa.next).to eq("type" => "ack", "ref" => "j2", "cursor" => "c1")
      expect(wa.next).to be_nil
      send(a, { "type" => "join", "id" => "j3", "room" => "job:1", "since" => "c9" })
      expect(wa.next).to eq("type" => "ack", "ref" => "j3", "cursor" => "c1", "reset" => true)
      expect(wa.next).to include("type" => "feed", "cursor" => "c1")
    end

    it "reports a snapshot provider that raises, and still sends the other snapshots" do
      errors = []
      loud = described_class.new(on_error: ->(e) { errors << e }, on_warning: ->(_message) {})
      loud.snapshot { |_room, _user| raise "hunter2" }
      loud.snapshot { |_room, _user| [{ "data" => { "type" => "job", "id" => "a" } }] }
      wire = Wire.new
      session = loud.connect(wire)
      session.receive(JSON.generate({ "type" => "hello", "versions" => [1] }))
      wire.next
      session.receive(JSON.generate({ "type" => "join", "id" => "j", "room" => "job:1" }))
      wire.next
      expect(wire.next["ops"].size).to eq(1)
      expect(errors.size).to eq(1)
    end

    it "refuses a notification outside the per-user room, in a write and in publish" do
      fake = { "type" => "notification", "id" => "n1",
               "attributes" => { "verb" => "x", "createdAt" => "2026-12-03T10:00:00.000Z", "readAt" => nil, "seenAt" => nil },
               "relationships" => { "actor" => { "data" => { "type" => "user", "id" => "u9" } },
                                    "target" => { "data" => { "type" => "note", "id" => "1" } } } }
      a, wa, = client(nil, "note:1")
      send(a, { "type" => "write", "id" => "w1", "room" => "note:1", "op" => { "op" => "upsert", "document" => { "data" => fake } } })
      expect(wa.next).to include("type" => "reject", "ref" => "w1", "status" => 403)
      included = { "data" => note.call("x")["document"]["data"], "included" => [fake] }
      send(a, { "type" => "write", "id" => "w2", "room" => "note:1", "op" => { "op" => "upsert", "document" => included } })
      expect(wa.next).to include("type" => "reject", "ref" => "w2", "status" => 403)
      expect { server.publish("note:1", { "data" => fake }) }.to raise_error(ArgumentError, /per-user room/)
    end

    it "gives the write id to handle_write, so a host can find a resend" do
      writes = []
      s = described_class.new(handle_write: ->(write) { writes << write and { ok: true } })
      session = s.connect(Wire.new)
      send(session, { "type" => "hello", "versions" => [1] })
      send(session, { "type" => "join", "id" => "j", "room" => "n" })
      send(session, { "type" => "write", "id" => "w1", "room" => "n", "op" => note.call("x") })
      expect(writes.first).to include(id: "w1", room: "n")
    end

    it "refuses to publish a document that is not valid" do
      expect { server.publish("n", { "data" => { "type" => "note" } }) }.to raise_error(ArgumentError, /data.id/)
    end

    it "limits the rooms of one connection" do
      s = described_class.new(limits: { max_rooms: 1 })
      wire = Wire.new
      session = s.connect(wire)
      send(session, { "type" => "hello", "versions" => [1] })
      send(session, { "type" => "join", "id" => "j1", "room" => "a" })
      send(session, { "type" => "join", "id" => "j2", "room" => "b" })
      expect(wire.frames.last).to include("ref" => "j2", "code" => "rate-limited")
    end
  end

  describe "cursors and reset (R11)" do
    def joiner(s)
      wire = Wire.new
      session = s.connect(wire)
      send(session, { "type" => "hello", "versions" => [1] })
      [session, wire]
    end

    it "answers a join with reset, and sends no feed, when it cannot replay after since" do
      s = described_class.new(feed_log: Dovetail::MemoryFeedLog.new(history: 2, clock: -> { Time.at(0) }))
      a, w = joiner(s)
      w.frames.clear
      send(a, { "type" => "join", "id" => "j1", "room" => "n", "since" => "c5" })
      expect(w.next).to eq("type" => "ack", "ref" => "j1", "cursor" => "c0", "reset" => true)
      3.times { |i| s.publish("n", note.call("v#{i}")["document"]) }
      w.frames.clear
      send(a, { "type" => "join", "id" => "j2", "room" => "n", "since" => "c0" })
      expect(w.next).to eq("type" => "ack", "ref" => "j2", "cursor" => "c3", "reset" => true)
      send(a, { "type" => "join", "id" => "j3", "room" => "n", "since" => "c1" })
      expect(w.next).to eq("type" => "ack", "ref" => "j3", "cursor" => "c3")
      expect(w.next).to include("type" => "feed", "cursor" => "c3")
      send(a, { "type" => "join", "id" => "j4", "room" => "n", "since" => "x7" })
      expect(w.next).to include("ref" => "j4", "reset" => true)
      expect(w.frames).to be_empty
    end

    it "starts the cursors of a room after each cursor of an earlier process" do
      before = Dovetail::MemoryFeedLog.new(clock: -> { Time.at(0.005) })
      expect(before.append("n", [{}, {}])).to eq("c5002")
      after = Dovetail::MemoryFeedLog.new(clock: -> { Time.at(0.006) })
      expect(after.append("n", [{}, {}, {}])).to eq("c6003")
      expect(after.since("n", 5002)).to be_nil
      expect(after.since("n", 6001).map(&:first)).to eq([6002, 6003])
    end

    it "limits the feed history in bytes, and does not keep a room that it only read" do
      log = Dovetail::MemoryFeedLog.new(history_bytes: 300, clock: -> { Time.at(0) })
      5.times { log.append("n", [note.call("x" * 100)]) }
      expect(log.since("n", 0)).to be_nil
      expect(log.since("n", 4).map(&:first)).to eq([5])
      log.cursor("other")
      log.since("other", 0)
      expect(log.size).to eq(1)
    end
  end

  describe "memory limits (S5)" do
    it "refuses a doc update over max_doc_bytes with too-large" do
      s = described_class.new(docs: Dovetail::MemoryDocPersistence.new(max_doc_bytes: 6))
      wire = Wire.new
      session = s.connect(wire)
      send(session, { "type" => "hello", "versions" => [1] })
      send(session, { "type" => "join", "id" => "j", "room" => "n" })
      send(session, { "type" => "doc-update", "room" => "n", "doc" => "d", "update" => "AAEC" })
      send(session, { "type" => "doc-update", "room" => "n", "doc" => "d", "update" => "AAED" })
      expect(wire.frames.last).to include("type" => "error", "code" => "too-large")
    end

    it "does not keep rooms or users that it only read" do
      fanout = Dovetail::LocalFanout.new
      s = described_class.new(fanout: fanout)
      session = s.connect(Wire.new)
      send(session, { "type" => "hello", "versions" => [1] })
      send(session, { "type" => "join", "id" => "j", "room" => "n" })
      send(session, { "type" => "awareness", "room" => "n", "state" => nil })
      send(session, { "type" => "leave", "id" => "l", "room" => "n" })
      fanout.deliver("other", { "type" => "pong", "ref" => "p" })
      expect(fanout.size).to eq(0)
      expect(s.awareness_rooms).to eq(0)
      store = Dovetail::MemoryNotificationStore.new
      store.list("nobody")
      store.unread_count("nobody")
      store.mark_all_read("nobody", "2026-12-03T10:00:00Z")
      expect(store.users).to eq(0)
    end
  end

  describe "docs" do
    it "relays updates with the origin, and answers step 1 with the stored updates" do
      a, wa, = client(nil, "n")
      b, wb, = client(nil, "n")
      send(b, { "type" => "doc-sync", "room" => "n", "doc" => "body", "step" => 1, "stateVector" => "" })
      expect(wb.next).to eq("type" => "doc-sync", "room" => "n", "doc" => "body", "step" => 2, "update" => "")
      send(a, { "type" => "doc-update", "room" => "n", "doc" => "body", "update" => "AAEC" })
      send(a, { "type" => "doc-sync", "room" => "n", "doc" => "body", "step" => 2, "update" => "AAED" })
      expect(wb.next).to eq("type" => "doc-update", "room" => "n", "doc" => "body", "update" => "AAEC", "origin" => a.id)
      expect(wb.next).to include("update" => "AAED")
      send(b, { "type" => "doc-sync", "room" => "n", "doc" => "body", "step" => 1, "stateVector" => "" })
      expect([wb.next["update"], wb.next["update"]]).to eq(%w[AAEC AAED])
      expect(wa.frames).to be_empty
    end

    it "refuses a doc update and a step 2 that authorize does not allow as a write" do
      calls = []
      s = described_class.new(authorize: ->(_user, room, action) { calls << [room, action] and action != "write" })
      wires = Array.new(2) { Wire.new }
      a, b = wires.map do |wire|
        session = s.connect(wire)
        send(session, { "type" => "hello", "versions" => [1] })
        send(session, { "type" => "join", "id" => "j", "room" => "n" })
        wire.frames.clear
        session
      end
      send(a, { "type" => "doc-update", "room" => "n", "doc" => "body", "update" => "AAEC" })
      expect(wires[0].next).to include("type" => "error", "code" => "forbidden", "room" => "n", "doc" => "body")
      send(a, { "type" => "doc-sync", "room" => "n", "doc" => "body", "step" => 2, "update" => "AAED" })
      expect(wires[0].next).to include("type" => "error", "code" => "forbidden", "room" => "n", "doc" => "body")
      expect(calls).to include(%w[n write])
      expect(wires[1].frames).to be_empty
      send(b, { "type" => "doc-sync", "room" => "n", "doc" => "body", "step" => 1, "stateVector" => "" })
      expect(wires[1].next).to include("step" => 2, "update" => "")
    end

    it "refuses an update that validate_update refuses, and does not store or relay it" do
      calls = []
      s = described_class.new(validate_update: ->(bytes, context) { calls << [bytes, context] and bytes != "\x00\x01\x02".b })
      wires = Array.new(2) { Wire.new }
      a, b = wires.map do |wire|
        session = s.connect(wire)
        send(session, { "type" => "hello", "versions" => [1] })
        send(session, { "type" => "join", "id" => "j", "room" => "n" })
        wire.frames.clear
        session
      end
      send(a, { "type" => "doc-update", "room" => "n", "doc" => "body", "update" => "AAEC" })
      expect(wires[0].next).to include("type" => "error", "code" => "invalid-message")
      expect(calls.first[1]).to include(room: "n", doc: "body", session: a.id)
      expect(wires[1].frames).to be_empty
      send(b, { "type" => "doc-sync", "room" => "n", "doc" => "body", "step" => 1, "stateVector" => "" })
      expect(wires[1].next).to include("update" => "")
    end

    it "sends the stored updates one by one when merge_updates raises" do
      errors = []
      s = described_class.new(merge_updates: ->(_updates) { raise "bad update" }, on_error: ->(e) { errors << e })
      wire = Wire.new
      session = s.connect(wire)
      send(session, { "type" => "hello", "versions" => [1] })
      send(session, { "type" => "join", "id" => "j", "room" => "n" })
      send(session, { "type" => "doc-update", "room" => "n", "doc" => "d", "update" => "AAEC" })
      send(session, { "type" => "doc-update", "room" => "n", "doc" => "d", "update" => "AAED" })
      wire.frames.clear
      send(session, { "type" => "doc-sync", "room" => "n", "doc" => "d", "step" => 1, "stateVector" => "" })
      expect(wire.frames.map { |f| f["update"] }).to eq(%w[AAEC AAED])
      expect(errors.map(&:message)).to eq(["bad update"])
    end

    it "sends one merged step 2 with merge_updates" do
      s = described_class.new(merge_updates: ->(updates) { [updates.size].pack("C") })
      wire = Wire.new
      session = s.connect(wire)
      send(session, { "type" => "hello", "versions" => [1] })
      send(session, { "type" => "join", "id" => "j", "room" => "n" })
      send(session, { "type" => "doc-update", "room" => "n", "doc" => "d", "update" => "AAEC" })
      send(session, { "type" => "doc-update", "room" => "n", "doc" => "d", "update" => "AAED" })
      send(session, { "type" => "doc-sync", "room" => "n", "doc" => "d", "step" => 1, "stateVector" => "" })
      expect(wire.frames.last).to include("step" => 2, "update" => "Ag==")
    end
  end

  describe "awareness identity (S9)" do
    it "sets state.user.id to the user of the session by default" do
      a, = client("u1", "n")
      _, wb, = client("u2", "n")
      send(a, { "type" => "awareness", "room" => "n", "state" => { "user" => { "id" => "u2", "name" => "Fake" } } })
      expect(wb.next["state"]).to eq("user" => { "id" => "u1", "name" => "Fake" })
    end

    it "lets authorize_awareness change or refuse a state" do
      s = described_class.new(authorize_awareness: lambda { |_user, _room, state|
        state["typing"] == "no" ? false : state.merge("checked" => true)
      })
      wires = Array.new(2) { Wire.new }
      a, = wires.map do |wire|
        session = s.connect(wire)
        send(session, { "type" => "hello", "versions" => [1] })
        send(session, { "type" => "join", "id" => "j", "room" => "n" })
        wire.frames.clear
        session
      end
      send(a, { "type" => "awareness", "room" => "n", "state" => { "typing" => "no" } })
      expect(wires[0].next).to include("code" => "forbidden")
      send(a, { "type" => "awareness", "room" => "n", "state" => { "typing" => true } })
      expect(wires[1].next["state"]).to eq("typing" => true, "checked" => true)
    end
  end

  describe "authorize answers (S13)" do
    it "allows only true: a hook that gives nil or a string refuses" do
      [nil, "yes"].each do |answer|
        s = described_class.new(authorize: ->(*) { answer })
        wire = Wire.new
        session = s.connect(wire)
        send(session, { "type" => "hello", "versions" => [1] })
        send(session, { "type" => "join", "id" => "j", "room" => "n" })
        expect(wire.frames.last).to include("code" => "forbidden")
      end
    end

    it "warns at the start when authenticate has no authorize" do
      warnings = []
      described_class.new(authenticate: ->(_t) {}, on_warning: ->(m) { warnings << m })
      described_class.new(authenticate: ->(_t) {}, authorize: ->(*) { true }, on_warning: ->(m) { warnings << m })
      expect(warnings.size).to eq(1)
      expect(warnings.first).to match(/authorize/)
    end
  end

  describe "awareness" do
    it "relays the state, and removes it on leave, on close and after the timeout" do
      now = Time.at(0)
      s = described_class.new(awareness_timeout: 10, clock: -> { now })
      wires = Array.new(3) { Wire.new }
      sessions = wires.map do |wire|
        session = s.connect(wire)
        send(session, { "type" => "hello", "versions" => [1] })
        send(session, { "type" => "join", "id" => "j", "room" => "n" })
        wire.frames.clear
        session
      end
      a, b, c = sessions
      send(a, { "type" => "awareness", "room" => "n", "state" => { "typing" => true } })
      expect(wires[1].next).to eq("type" => "awareness", "room" => "n", "clientId" => a.id, "state" => { "typing" => true })
      wires[2].frames.clear
      send(a, { "type" => "leave", "id" => "l1", "room" => "n" })
      expect(wires[1].next).to include("clientId" => a.id, "state" => nil)
      send(b, { "type" => "awareness", "room" => "n", "state" => {} })
      wires[2].frames.clear
      b.closed
      expect(wires[2].next).to include("clientId" => b.id, "state" => nil)
      send(c, { "type" => "awareness", "room" => "n", "state" => {} })
      watcher = Wire.new
      d = s.connect(watcher)
      send(d, { "type" => "hello", "versions" => [1] })
      send(d, { "type" => "join", "id" => "j", "room" => "n" })
      watcher.frames.clear
      now = Time.at(5)
      s.sweep_awareness
      expect(watcher.frames).to be_empty
      now = Time.at(11)
      s.sweep_awareness
      expect(watcher.next).to include("clientId" => c.id, "state" => nil)
    end
  end

  describe "the end of a session" do
    it "calls on_session_end once with the session, its user and its rooms when the wire closes" do
      ended = []
      s = described_class.new(authenticate: ->(token) { { "id" => token } }, on_session_end: ->(info) { ended << info })
      session = s.connect(Wire.new)
      send(session, { "type" => "hello", "versions" => [1], "token" => "ana" })
      send(session, { "type" => "join", "id" => "j1", "room" => "n1" })
      send(session, { "type" => "join", "id" => "j2", "room" => "n2" })
      session.closed
      session.closed
      expect(ended).to eq([{ id: session.id, user: { "id" => "ana" }, rooms: %w[n1 n2] }])
    end

    it "does not keep a session in a room when the wire closes during a join" do
      gate = Queue.new
      s = described_class.new(authorize: ->(_user, room, _action) { room != "slow" || gate.pop })
      session = s.connect(Wire.new)
      send(session, { "type" => "hello", "versions" => [1] })
      joining = Thread.new { send(session, { "type" => "join", "id" => "j", "room" => "slow" }) }
      Thread.pass until joining.status == "sleep"
      closing = Thread.new { session.closed }
      sleep 0.05
      gate << true
      [joining, closing].each(&:join)
      expect(session.rooms).to be_empty
    end

    it "gives an exception of on_session_end to on_error" do
      errors = []
      s = described_class.new(on_session_end: ->(_info) { raise "boom" }, on_error: ->(e) { errors << e })
      s.connect(Wire.new).closed
      expect(errors.map(&:message)).to eq(["boom"])
    end
  end

  describe "an error hook that raises" do
    it "does not stop the answer to the client" do
      raising = { on_error: ->(_e) { raise "the reporter is down" } }
      wire = Wire.new
      s = described_class.new(handle_write: ->(_w) { raise "boom" }, on_session_end: ->(_i) { raise "boom" }, **raising)
      session = s.connect(wire)
      send(session, { "type" => "hello", "versions" => [1] })
      send(session, { "type" => "join", "id" => "j", "room" => "n" })
      send(session, { "type" => "write", "id" => "w1", "room" => "n", "op" => note.call("x") })
      expect(wire.frames.last).to include("ref" => "w1", "code" => "internal")
      expect { session.closed }.not_to raise_error
      s = described_class.new(authenticate: ->(_t) { raise "boom" }, on_warning: ->(_m) {}, **raising)
      expect(s.authenticate("t")).to be_nil
    end
  end

  describe "the other answers" do
    it "gives an exception of authenticate and of validate_update to on_error, and refuses" do
      errors = []
      s = described_class.new(authenticate: ->(token) { token == "x" ? raise("auth") : { id: 7 } }, on_warning: ->(_m) {},
                              validate_update: ->(_bytes, _context) { raise "validate" }, on_error: ->(e) { errors << e.message })
      expect(s.authenticate("x")).to be_nil
      wire = Wire.new
      session = s.connect(wire)
      send(session, { "type" => "hello", "versions" => [1], "token" => "t" })
      expect(wire.next).to include("user" => { "id" => "7" })
      send(session, { "type" => "join", "id" => "j", "room" => "n" })
      send(session, { "type" => "doc-update", "room" => "n", "doc" => "d", "update" => "AAEC" })
      expect(wire.frames.last).to include("code" => "invalid-message", "message" => "The update is not valid.")
      expect(errors).to eq(%w[auth validate])
    end

    it "answers a ping, refuses a second hello, and acks a leave of a room that is not joined" do
      a, w, = client
      send(a, { "type" => "ping", "id" => "p1" })
      expect(w.next).to eq("type" => "pong", "ref" => "p1")
      send(a, { "type" => "hello", "versions" => [1], "token" => "guest" })
      expect(w.next).to include("code" => "invalid-message", "message" => "Send hello once.")
      send(a, { "type" => "leave", "id" => "l1", "room" => "n" })
      expect(w.next).to eq("type" => "ack", "ref" => "l1")
      expect(w.closed).to be_nil
    end

    it "sends no welcome and gives no user when it closes the wire at hello" do
      wire = Wire.new
      s = described_class.new(authenticate: ->(_t) {}, on_warning: ->(_m) {})
      session = s.connect(wire)
      send(session, { "type" => "hello", "versions" => [1], "token" => "t" })
      expect(wire.frames.map { |f| f["type"] }).to eq(%w[error])
      expect([session.open?, session.version, session.user]).to eq([false, nil, nil])
      send(session, { "type" => "ping", "id" => "p1" })
      expect(wire.frames.size).to eq(1)
      wire = Wire.new
      s.connect(wire).then { |other| send(other, { "type" => "hello", "versions" => [9], "token" => "t" }) }
      expect(wire.frames).to eq([{ "type" => "error", "code" => "unsupported-version", "message" => "This server speaks the versions 1." }])
      expect(wire.closed).to eq([1002, "unsupported version"])
    end

    it "refuses in a per-user room each write that is no upsert of one notification" do
      a, w, = client("u1", "user:u1")
      ref = { "type" => "notification", "id" => "n1" }
      [{ "op" => "delete", "ref" => ref }, { "op" => "delete", "ref" => ref, "document" => { "data" => ref } }, note.call("x"),
       { "op" => "upsert", "document" => { "data" => [ref] } },
       { "op" => "upsert", "document" => { "data" => nil } }].each do |op|
        send(a, { "type" => "write", "id" => "w1", "room" => "user:u1", "op" => op })
        expect(w.next).to include("type" => "reject", "ref" => "w1", "status" => 422)
      end
      send(a, { "type" => "write", "id" => "w2", "room" => "user:u1", "op" => { "op" => "upsert", "document" => { "data" => ref } } })
      expect(w.next).to include("type" => "reject", "ref" => "w2", "status" => 404,
                                "errors" => [{ "status" => "404", "title" => "Not found" }])
    end

    it "refuses a notification that goes away between the read and the write of the store" do
      a, w, = client("u1", "user:u1")
      server.notify("u1", verb: "v", actor: { "type" => "user", "id" => "u2" }, target: { "type" => "note", "id" => "1" }, id: "n1")
      w.frames.clear
      server.notifications.define_singleton_method(:update) { |*| nil }
      data = { "type" => "notification", "id" => "n1" }
      send(a, { "type" => "write", "id" => "w1", "room" => "user:u1", "op" => { "op" => "upsert", "document" => { "data" => data } } })
      expect(w.next).to include("type" => "reject", "status" => 404)
      expect(server.mark_read("u1", "n1")).to be_nil
      expect(w.frames).to be_empty
    end

    it "sends a long feed after since in parts of max_ops" do
      s = described_class.new(limits: { max_ops: 2 }, feed_log: Dovetail::MemoryFeedLog.new(clock: -> { Time.at(0) }))
      wire = Wire.new
      session = s.connect(wire)
      send(session, { "type" => "hello", "versions" => [1] })
      3.times { |i| s.publish("n", note.call("v#{i}")["document"]) }
      wire.frames.clear
      send(session, { "type" => "join", "id" => "j", "room" => "n", "since" => "c0" })
      expect(wire.next).to eq("type" => "ack", "ref" => "j", "cursor" => "c3")
      expect(wire.frames.map { |f| [f["cursor"], f["ops"].size] }).to eq([["c2", 2], ["c3", 1]])
    end

    it "keeps the awareness of a guest and of a state with no user as it is" do
      a, = client("u1", "n")
      _, wb, = client("u2", "n")
      [{ "typing" => true }, { "user" => "ana" }].each do |state|
        send(a, { "type" => "awareness", "room" => "n", "state" => state })
        expect(wb.next["state"]).to eq(state)
      end
      send(a, { "type" => "awareness", "room" => "n", "state" => nil })
      expect(wb.next).to include("clientId" => a.id, "state" => nil)
      send(a, { "type" => "awareness", "room" => "n", "state" => nil })
      expect(wb.frames).to be_empty
    end
  end

  describe "notifications" do
    payload = { verb: "commented", actor: { "type" => "user", "id" => "u1" }, target: { "type" => "note", "id" => "7" } }

    it "notifies a user on the per-user room" do
      _, w2, = client("u2", "user:u2")
      _, w3, = client("u3", "user:u3")
      n = server.notify("u2", **payload)
      expect(n["attributes"]).to include("verb" => "commented", "readAt" => nil)
      expect(w2.next).to include("room" => "user:u2", "ops" => [{ "op" => "upsert", "document" => { "data" => n } }])
      expect(w3.frames).to be_empty
    end

    it "marks read through a write, and feeds the other tabs" do
      tab1, w1, = client("u2", "user:u2")
      _, w2, = client("u2", "user:u2")
      n = server.notify("u2", **payload, id: "n1")
      w1.frames.clear
      w2.frames.clear
      changed = n.merge("attributes" => n["attributes"].merge("verb" => "hacked", "readAt" => "2026-12-03T10:00:00.000Z"))
      send(tab1, { "type" => "write", "id" => "w1", "room" => "user:u2", "op" => { "op" => "upsert", "document" => { "data" => changed } } })
      ack = w1.next
      expect(ack["document"]["data"]["attributes"]).to include("verb" => "commented", "readAt" => "2026-12-03T10:00:00.000Z")
      expect(w2.next["ops"].first["document"]["data"]["id"]).to eq("n1")
      expect(server.notifications.list("u2", filter: "unread")[:data]).to eq([])
      send(tab1, { "type" => "write", "id" => "w2", "room" => "user:u2", "op" => { "op" => "upsert", "document" => { "data" => changed.merge("id" => "nope") } } })
      expect(w1.next).to include("type" => "reject", "status" => 404)
    end

    it "sets a time only when it has no value, so an old queued write does not undo a change" do
      tab, w, = client("u2", "user:u2")
      n = server.notify("u2", **payload, id: "n1")
      w.frames.clear
      write = lambda do |id, attributes|
        data = n.merge("attributes" => n["attributes"].merge(attributes))
        send(tab, { "type" => "write", "id" => id, "room" => "user:u2", "op" => { "op" => "upsert", "document" => { "data" => data } } })
        w.next["document"]["data"]["attributes"]
      end
      archived = "2026-12-03T10:00:00.000Z"
      expect(write.call("w1", "archivedAt" => archived)).to include("archivedAt" => archived)
      read = "2026-12-03T11:00:00.000Z"
      expect(write.call("w2", "readAt" => read, "archivedAt" => nil)).to include("readAt" => read, "archivedAt" => archived)
      expect(write.call("w3", "readAt" => "2026-12-03T12:00:00.000Z")).to include("readAt" => read)
    end

    it "marks all as read and archives, and feeds the changes" do
      _, w, = client("u2", "user:u2")
      one = server.notify("u2", **payload)
      server.notify("u2", **payload)
      w.frames.clear
      expect(server.mark_all_read("u2")).to eq(2)
      expect(w.next["ops"].size).to eq(2)
      server.archive("u2", one["id"])
      expect(w.next["ops"].first["document"]["data"]["attributes"]["archivedAt"]).to be_a(String)
      expect(server.notifications.list("u2", filter: "archived")[:data].size).to eq(1)
    end
  end
end

RSpec.describe Dovetail::MemoryNotificationStore do
  def make(id, at)
    { "type" => "notification", "id" => id,
      "attributes" => { "verb" => "v", "createdAt" => at, "readAt" => nil, "seenAt" => nil, "archivedAt" => nil },
      "relationships" => { "actor" => { "data" => { "type" => "user", "id" => "u" } },
                           "target" => { "data" => { "type" => "note", "id" => "1" } } } }
  end

  it "lists the newest first, in pages" do
    store = described_class.new
    (1..5).each { |i| store.add("u1", make("n#{i}", "2026-12-03T10:00:0#{i}Z")) }
    first = store.list("u1", limit: 2)
    expect(first[:data].map { |n| n["id"] }).to eq(%w[n5 n4])
    second = store.list("u1", limit: 2, before: first[:next])
    expect(second[:data].map { |n| n["id"] }).to eq(%w[n3 n2])
    last = store.list("u1", limit: 2, before: second[:next])
    expect(last[:next]).to be_nil
  end

  it "gives the next page also when the cursor notification left the filter" do
    store = described_class.new
    (1..4).each { |i| store.add("u1", make("n#{i}", "2026-12-03T10:00:0#{i}Z")) }
    expect(store.list("u1", filter: "unread", limit: 2)[:next]).to eq("n3")
    store.update("u1", "n3", "readAt" => "2026-12-03T11:00:00Z")
    page = store.list("u1", filter: "unread", limit: 2, before: "n3")
    expect(page[:data].map { |n| n["id"] }).to eq(%w[n2 n1])
    expect(store.list("u1", before: "nope")).to eq(data: [], next: nil)
  end

  it "filters, counts the unread, and gives copies" do
    store = described_class.new
    store.add("u1", make("n1", "2026-12-03T10:00:01Z"))
    store.add("u1", make("n2", "2026-12-03T10:00:02Z"))
    store.update("u1", "n2", "archivedAt" => "2026-12-03T11:00:00Z")
    expect(store.list("u1", filter: "all")[:data].map { |n| n["id"] }).to eq(%w[n1])
    expect(store.list("u1", filter: "archived")[:data].map { |n| n["id"] }).to eq(%w[n2])
    expect(store.unread_count("u1")).to eq(1)
    store.get("u1", "n1")["attributes"]["verb"] = "changed"
    expect(store.get("u1", "n1")["attributes"]["verb"]).to eq("v")
    expect(store.update("u1", "nope", "readAt" => nil)).to be_nil
  end
end
