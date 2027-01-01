# frozen_string_literal: true

require "json"

RSpec.describe Dovetail::Protocol do
  let(:client) do
    doc = { "data" => { "type" => "note", "id" => "1", "attributes" => { "title" => "Plan" } } }
    [
      { "type" => "hello", "versions" => [1], "token" => "t", "client" => { "name" => "d", "version" => "1" } },
      { "type" => "join", "id" => "r1", "room" => "note:1", "since" => "c9" },
      { "type" => "leave", "id" => "r3", "room" => "note:1" },
      { "type" => "write", "id" => "r4", "room" => "note:1", "op" => { "op" => "upsert", "document" => doc } },
      { "type" => "write", "id" => "r5", "room" => "n",
        "op" => { "op" => "delete", "ref" => { "type" => "note", "id" => "1" } } },
      { "type" => "doc-update", "room" => "note:1", "doc" => "body", "update" => "AAEC" },
      { "type" => "doc-sync", "room" => "note:1", "doc" => "body", "step" => 1, "stateVector" => "" },
      { "type" => "awareness", "room" => "note:1", "state" => nil },
      { "type" => "ping", "id" => "p1" }
    ]
  end

  def failure(frame, **options)
    result = described_class.parse(frame, **options)
    raise "the message was accepted" if result.ok?

    result.error
  end

  it "accepts each client message, as text and as a hash" do
    client.each do |message|
      expect(described_class.parse(JSON.generate(message), from: :client).message).to eq(message)
      expect(described_class.parse(message, from: :client)).to be_ok
    end
  end

  it "accepts server messages from the server only" do
    welcome = { "type" => "welcome", "version" => 1, "session" => "s1" }
    expect(described_class.parse(welcome, from: :server)).to be_ok
    expect(failure(welcome, from: :client)).to include(code: "invalid-message", path: "type")
  end

  it "names the path of the first wrong field, as @dovetail-ts/protocol does" do
    expect(failure('{"type":"join","id":"r1"}')[:path]).to eq("room")
    expect(failure({ "type" => "hello", "versions" => [1, "two"] })[:path]).to eq("versions[1]")
    document = { "data" => [{ "type" => "n", "id" => "1" }, { "type" => "n" }] }
    bad = { "type" => "write", "id" => "r", "room" => "a", "op" => { "op" => "upsert", "document" => document } }
    expect(failure(bad)[:path]).to eq("op.document.data[1].id")
    expect(failure({ "type" => "doc-update", "room" => "a", "doc" => "d", "update" => "%%%" })[:path]).to eq("update")
    expect(failure({ "type" => "doc-sync", "room" => "a", "doc" => "d", "step" => 3 })[:path]).to eq("step")
  end

  it "accepts a partial notification only in a client write to a per-user room" do
    partial = { "type" => "notification", "id" => "n1", "attributes" => { "readAt" => "2026-12-03T10:00:00Z" } }
    upsert = ->(data) { { "op" => "upsert", "document" => { "data" => data } } }
    write = ->(room, data) { { "type" => "write", "id" => "w1", "room" => room, "op" => upsert.call(data) } }
    expect(described_class.parse(write.call("user:u1", partial), from: :client)).to be_ok
    expect(described_class.parse(write.call("user:u1", { "type" => "notification", "id" => "n1" }), from: :client)).to be_ok
    expect(failure(write.call("note:1", partial), from: :client)[:path]).to eq("op.document.data.attributes.verb")
    bad = partial.merge("attributes" => { "readAt" => "yesterday" })
    expect(failure(write.call("user:u1", bad), from: :client)[:path]).to eq("op.document.data.attributes.readAt")
    feed = { "type" => "feed", "room" => "user:u1", "cursor" => "c1", "ops" => [upsert.call(partial)] }
    expect(failure(feed, from: :server)[:path]).to eq("ops[0].document.data.attributes.verb")
  end

  it "accepts an ack with reset, and refuses a reset that is not a boolean" do
    expect(described_class.parse({ "type" => "ack", "ref" => "j1", "cursor" => "c3", "reset" => true }, from: :server)).to be_ok
    expect(failure({ "type" => "ack", "ref" => "j1", "reset" => "yes" }, from: :server)[:path]).to eq("reset")
  end

  it "refuses text that is not JSON, and JSON that is not an object" do
    expect(failure("{nope")).to include(code: "invalid-message", path: "")
    expect(failure("[1]")[:path]).to eq("")
  end

  it "applies the limits with the code too-large" do
    expect(failure("x" * 40, limits: { max_message_bytes: 10 })[:code]).to eq("too-large")
    expect(failure({ "type" => "join", "id" => "r" * 300, "room" => "a" })).to include(code: "too-large", path: "id")
    deep = { "type" => "awareness", "room" => "a", "state" => {} }
    inner = deep["state"]
    40.times { inner = (inner["x"] = {}) }
    expect(failure(deep)[:code]).to eq("too-large")
    expect(failure("#{'[' * 200}#{']' * 200}")[:code]).to eq("too-large")
  end

  it "checks the fields of a notification resource" do
    n = { "type" => "notification", "id" => "n1",
          "attributes" => { "verb" => "commented", "createdAt" => "yesterday", "readAt" => nil, "seenAt" => nil },
          "relationships" => { "actor" => { "data" => { "type" => "user", "id" => "u1" } },
                               "target" => { "data" => { "type" => "note", "id" => "1" } } } }
    write = { "type" => "write", "id" => "w", "room" => "user:u1", "op" => { "op" => "upsert", "document" => { "data" => n } } }
    expect(failure(write)[:path]).to eq("op.document.data.attributes.createdAt")
    n["attributes"]["createdAt"] = "2026-12-03T10:00:00.000Z"
    expect(described_class.parse(write)).to be_ok
  end

  # Each check with an accepted message, and with one wrong field: the message, the path, the text.
  ref = { "type" => "note", "id" => "1" }
  feed = ->(op) { { "type" => "feed", "room" => "a", "cursor" => "c1", "ops" => [op] } }
  upsert = ->(document) { feed.call({ "op" => "upsert", "document" => document }) }
  reject = { "type" => "reject", "ref" => "w1", "status" => 422, "errors" => [] }
  relation = ->(value) { upsert.call({ "data" => ref.merge("relationships" => { "r" => value }) }) }
  state = ->(value) { { "type" => "awareness", "room" => "a", "state" => { "x" => value } } }
  refused = [
    [{ "type" => "nope" }, "type", "type is not a known message type"],
    [reject.merge("status" => 500), "status", "status must be a 4xx status"],
    [reject.merge("status" => "422"), "status", "status must be an integer"],
    [reject.merge("errors" => [{ "title" => 1 }]), "errors[0].title", "errors[0].title must be a string"],
    [reject.merge("errors" => [{ "source" => { "pointer" => 1 } }]), "errors[0].source.pointer",
     "errors[0].source.pointer must be a string"],
    [reject.merge("errors" => [{ "source" => 1 }]), "errors[0].source", "errors[0].source must be an object"],
    [reject.merge("errors" => [{ "meta" => 1 }]), "errors[0].meta", "errors[0].meta must be an object"],
    [{ "type" => "error", "code" => "nope", "message" => "m" }, "code", "code is not a known code"],
    [feed.call({ "op" => "move" }), "ops[0].op", "ops[0].op must be 'upsert' or 'delete'"],
    [upsert.call({}), "ops[0].document.data", "ops[0].document.data is required"],
    [upsert.call({ "data" => nil, "included" => 1 }), "ops[0].document.included", "ops[0].document.included must be an array"],
    [upsert.call({ "data" => nil, "included" => [ref, {}] }), "ops[0].document.included[1].type",
     "ops[0].document.included[1].type must be a string"],
    [relation.call({ "data" => [ref, 1] }), "ops[0].document.data.relationships.r.data[1]",
     "ops[0].document.data.relationships.r.data[1] must be an object"],
    [relation.call({ "data" => ref, "links" => Float::NAN }), "ops[0].document.data.relationships.r.links",
     "ops[0].document.data.relationships.r.links must be a finite number"],
    [state.call(Float::INFINITY), "state.x", "state.x must be a finite number"],
    [state.call([1, :symbol]), "state.x[1]", "state.x[1] must be a JSON value"],
    [state.call({ "y" => Time.now }), "state.x.y", "state.x.y must be a JSON value"],
    [{ "type" => "join", "id" => "", "room" => "a" }, "id", "id must not be empty"]
  ]

  accepted = [
    { "type" => "welcome", "version" => 1, "session" => "s", "user" => { "id" => "u" } },
    { "type" => "ack", "ref" => "r", "document" => { "data" => nil } },
    { "type" => "ack", "ref" => "r", "reset" => false },
    reject.merge("errors" => [{ "id" => "1", "status" => "422", "source" => { "pointer" => "/a" }, "meta" => {} }]),
    { "type" => "error", "code" => "internal", "message" => "m" },
    { "type" => "pong", "ref" => "p" },
    upsert.call({ "data" => ref, "included" => [ref], "meta" => { "a" => [1, 1.5, true, false, nil, "s"] } }),
    relation.call({ "data" => nil }), relation.call({ "data" => ref }), relation.call({ "data" => [ref] })
  ]

  accepted.each do |message|
    it "accepts another message of a server: #{message}" do
      expect(described_class.parse(message).error).to be_nil
    end
  end

  refused.each do |message, path, text|
    it "refuses a wrong field: #{text}" do
      expect(failure(message)).to eq(code: "invalid-message", path: path, message: text)
    end
  end

  it "limits the ops of a feed, and the nesting of a value" do
    ops = Array.new(3, { "op" => "delete", "ref" => { "type" => "note", "id" => "1" } })
    long = { "type" => "feed", "room" => "a", "cursor" => "c1", "ops" => ops }
    expect(failure(long, limits: { max_ops: 2 })).to include(code: "too-large", path: "ops")
    nested = ->(value) { { "type" => "awareness", "room" => "a", "state" => { "x" => value } } }
    limits = { max_depth: 2 }
    expect(described_class.parse(nested.call([1]), limits: limits)).to be_ok
    expect(failure(nested.call([[1]]), limits: limits)).to include(code: "too-large", path: "state.x[0]")
    expect(failure(nested.call([{}]), limits: limits)).to include(code: "too-large", path: "state.x[0]")
  end

  it "negotiates the highest common version" do
    expect(described_class.negotiate_version([1, 2], [1])).to eq(1)
    expect(described_class.negotiate_version([9], [1])).to be_nil
  end

  it "names the per-user room" do
    expect(described_class.user_room("u1")).to eq("user:u1")
    expect(described_class.user_room?("user:u1")).to be(true)
    expect(described_class.user_room?("user:")).to be(false)
  end

  it "never raises, also on a string that is not valid UTF-8 (S11)" do
    bad = "\xff\xfe".b.force_encoding("UTF-8")
    update = { "type" => "doc-update", "room" => "a", "doc" => "d", "update" => bad }
    expect(failure(update)).to include(code: "invalid-message", path: "update")
    expect(failure(JSON.generate(update.merge("update" => "AA==")).sub("AA==", bad))[:code]).to eq("invalid-message")
    expect(failure({ "type" => "join", "id" => bad, "room" => "a" })[:path]).to eq("id")
    expect(failure({ "type" => "awareness", "room" => "a", "state" => { "x" => bad } })[:path]).to eq("state.x")
  end

  # `Date.parse` of JavaScript gives NaN for another time in the hour 24.
  it "takes the hour 24 only as the end of a day" do
    valid = ["2026-12-03T23:59:59Z", "2026-12-03T24:00:00Z", "2026-12-03T24:00:00.000+01:00"]
    wrong = ["2026-12-03T24:30:00Z", "2026-12-03T24:00:01Z", "2026-12-03T24:00:00.5Z"]
    expect(valid.map { |text| described_class.date_time?(text) }).to all(be(true))
    expect(wrong.map { |text| described_class.date_time?(text) }).to all(be(false))
  end

  # The parity cases of @dovetail-ts/protocol (packages/protocol/tests/parity.json) (S12).
  JSON.parse(File.read(File.expand_path("../../../../packages/protocol/tests/parity.json", __dir__))).each do |c|
    it "parity: #{c['name']}" do
      limits = (c["limits"] || {}).transform_keys { |key| key.gsub(/[A-Z]/) { |letter| "_#{letter.downcase}" }.to_sym }
      [c["message"], JSON.generate(c["message"])].each do |input|
        result = described_class.parse(input, from: c["from"].to_sym, limits: limits)
        if c["ok"]
          expect(result.error).to be_nil
        else
          expect(result.error).to include(code: c["code"], path: c["path"])
        end
      end
    end
  end

  it "has the error codes of @dovetail-ts/protocol" do
    source = File.read(File.expand_path("../../../../packages/protocol/src/messages.ts", __dir__))
    described_class::ERROR_CODES.each { |code| expect(source).to include("'#{code}'") }
  end
end
