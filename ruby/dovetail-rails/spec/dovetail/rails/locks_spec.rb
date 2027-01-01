# frozen_string_literal: true

require "net/http"
require_relative "../../support/endpoint_server"

RSpec.describe "Dovetail::Rails locks" do
  let(:ana) { { "id" => "u1", "name" => "Ana" } }
  let(:ben) { { "id" => "u2", "name" => "Ben" } }
  let(:note) { Note.create!(title: "Plan") }

  before do
    Rails.cache.clear
    Dovetail::Rails.reset!
    Dovetail::Rails.configure do |c|
      c.fanout = Dovetail::LocalFanout.new
      c.feed_log = Dovetail::MemoryFeedLog.new
      c.authenticate = ->(token) { { "id" => token, "name" => token.upcase } }
      c.authorize = ->(*) { true }
    end
  end

  after { Dovetail::Rails.reset! }

  def member(room)
    wire = Wire.new
    session = Dovetail::Rails.server.connect(wire)
    session.receive(JSON.generate({ "type" => "hello", "versions" => [1], "token" => "u9" }))
    session.receive(JSON.generate({ "type" => "join", "id" => "j", "room" => room }))
    wire
  end

  it "has one keeper for the process, with the locks in Rails.cache" do
    first = Dovetail::Rails.locks
    expect(Dovetail::Rails.locks).to be(first)
    expect(Dovetail::Rails.locks.acquire(note, ana)[:ok]).to be(true)
    other = Dovetail::Locks::Keeper.new(Dovetail::Rails.server, store: Dovetail::Rails::CacheLockStore.new(Rails.cache))
    expect(other.acquire(note, ben)).to include(ok: false)
    expect(other.held_by?(note, ana)).to be(true)
  end

  it "names the lock of a model by its JSON:API type" do
    lock = Dovetail::Rails.locks.acquire(note, ana)[:lock]
    expect(lock["id"]).to eq("note:#{note.id}")
    expect(lock["relationships"]["target"]["data"]).to eq("type" => "note", "id" => note.id.to_s)
  end

  it "raises Locked for a write of a user that does not have the lock" do
    expect { Dovetail::Rails.lock!(note, ana) }.to raise_error(Dovetail::Rails::Locked, /no user has the lock/)
    Dovetail::Rails.locks.acquire(note, ana)
    expect(Dovetail::Rails.lock!(note, ana)).to be(true)
    expect { Dovetail::Rails.lock!(note, ben) }.to raise_error(Dovetail::Rails::Locked) do |error|
      expect(error.lock["attributes"]["holderName"]).to eq("Ana")
      expect(error.message).to include("Ana has the lock")
    end
  end

  it "takes the time and the take-over rule from the configuration" do
    Dovetail::Rails.config.lock_ttl = 5
    Dovetail::Rails.config.lock_take_over = ->(user, _lock) { user["id"] == "u2" }
    lock = Dovetail::Rails.locks.acquire(note, ana)[:lock]
    expect(lock["attributes"]["ttl"]).to be_between(4000, 5000)
    expect(Dovetail::Rails.locks.can_take_over?(note, ben)).to be(true)
    expect(Dovetail::Rails.locks.can_take_over?(note, ana)).to be(false)
  end

  it "sends the lock to the members of the lock room, and to a member that joins later" do
    wire = member("lock:note:#{note.id}")
    Dovetail::Rails.locks.acquire(note, ana)
    op = wire.frames.select { |f| f["type"] == "feed" }.last["ops"].last
    expect(op["document"]["data"]).to include("type" => "record-lock", "id" => "note:#{note.id}")
    late = member("lock:note:#{note.id}")
    expect(late.frames.select { |f| f["type"] == "feed" }.size).to eq(1)
    Dovetail::Rails.locks.release(note, ana)
    expect(wire.frames.last["ops"]).to eq([{ "op" => "delete", "ref" => { "type" => "record-lock", "id" => "note:#{note.id}" } }])
  end

  describe Dovetail::Rails::CacheLockStore do
    let(:store) { described_class.new(Rails.cache) }
    let(:now) { Time.now }

    def lock(holder, from = now)
      { "type" => "record-lock", "id" => "note:1",
        "attributes" => { "acquiredAt" => Dovetail::Locks.iso(from), "expiresAt" => Dovetail::Locks.iso(from + 30) },
        "relationships" => { "holder" => { "data" => { "type" => "user", "id" => holder } } } }
    end

    it "gives the lock to the first user, and keeps the start time of a renew" do
      expect(Dovetail::Locks.holder(store.take(lock("u1"), now, false))).to eq("u1")
      expect(Dovetail::Locks.holder(store.take(lock("u2"), now, false))).to eq("u1")
      renewed = store.take(lock("u1", now + 10), now + 10, false)
      expect(renewed["attributes"]).to eq("acquiredAt" => Dovetail::Locks.iso(now),
                                          "expiresAt" => Dovetail::Locks.iso(now + 40))
      expect(Dovetail::Locks.holder(store.take(lock("u2"), now, true))).to eq("u2")
    end

    it "forgets a lock when its time ended, and drops the lock of its holder only" do
      store.take(lock("u1"), now, false)
      expect(store.drop("note:1", "u2", now)).to be(false)
      expect(store.get("note:1", now + 31)).to be_nil
      expect(Dovetail::Locks.holder(store.take(lock("u2", now + 31), now + 31, false))).to eq("u2")
      expect(store.drop("note:1", "u2", now + 31)).to be(true)
      expect(store.get("note:1", now + 31)).to be_nil
    end
  end

  describe "the endpoint of Dovetail::Rails.app" do
    let(:web) { EndpointServer.new }

    after { web.stop }

    it "serves the locks under /locks" do
      request = Net::HTTP::Post.new("/locks", { "Authorization" => "Bearer u1" })
      request.body = JSON.generate(action: "acquire", target: { type: "note", id: "1" })
      response = Net::HTTP.start("127.0.0.1", web.port) { |http| http.request(request) }
      expect(response.code).to eq("200")
      expect(JSON.parse(response.body).dig("data", "attributes", "holderName")).to eq("U1")
      request["Authorization"] = "Bearer u2"
      response = Net::HTTP.start("127.0.0.1", web.port) { |http| http.request(request) }
      expect(response.code).to eq("409")
      expect(Net::HTTP.get_response(web.uri("/locks-more")).code).to eq("404")
    end
  end
end
