# frozen_string_literal: true

require "net/http"
require_relative "../../support/endpoint_server"

RSpec.describe "Dovetail::Rails AI responses" do
  let(:ana) { { "id" => "u1", "name" => "Ana" } }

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

  def texts(wire)
    wire.frames.select { |frame| frame["type"] == "feed" }.flat_map { |frame| frame["ops"] }.map do |op|
      op["document"]["data"]["attributes"].values_at("state", "text", "delta")
    end
  end

  it "has one set of responses for the process, with the responses in Rails.cache" do
    first = Dovetail::Rails.ai
    expect(Dovetail::Rails.ai).to be(first)
    response = Dovetail::Rails.ai.start(rooms: "chat:7", requester: ana)
    response << "Hel"
    other = Dovetail::Ai::Responses.new(Dovetail::Rails.server, store: Dovetail::Rails::CacheAiStore.new(Rails.cache))
    expect(other.get(response.id)["attributes"]["text"]).to eq("Hel")
    expect(other.cancel(response.id)).to be(true)
    other.stop
  end

  it "sends the text to the members of the room, and the whole text to a member that joins later" do
    Dovetail::Rails.config.ai_throttle = 0
    wire = member("chat:7")
    done = Dovetail::Rails.ai.stream(rooms: "chat:7", model: "m1", requester: ana) do |response|
      response << "Hel"
      expect(texts(member("chat:7"))).to eq([["streaming", "Hel", nil]])
      response << "lo"
      { stop_reason: "end_turn" }
    end
    expect(done["attributes"]).to include("state" => "done", "text" => "Hello", "stopReason" => "end_turn")
    expect(texts(wire)).to eq([["streaming", "", nil], ["streaming", nil, "Hel"], ["streaming", nil, "lo"],
                               ["done", "Hello", nil]])
    expect(texts(member("chat:7"))).to eq([["done", "Hello", nil]])
  end

  it "takes the cancel rule and the provider from the configuration" do
    Dovetail::Rails.config.ai_cancel = ->(user, _response) { user["id"] == "u2" }
    response = Dovetail::Rails.ai.start(requester: ana).resource
    expect(Dovetail::Rails.ai.can_cancel?({ "id" => "u2" }, response)).to be(true)
    expect(Dovetail::Rails.ai.can_cancel?({ "id" => "u3" }, response)).to be(false)
  end

  describe Dovetail::Rails::CacheAiStore do
    let(:store) { described_class.new(Rails.cache) }
    let(:now) { Time.now }

    def response(id, text = "")
      { "type" => "ai-response", "id" => id, "attributes" => { "state" => "streaming", "text" => text } }
    end

    it "keeps the responses of a room, and forgets one when its time ended" do
      store.save(response("r1", "Hel"), %w[chat:7], nil)
      store.save(response("r2"), %w[chat:7 user:u1], now + 60)
      store.save(response("r1", "Hello"), %w[chat:7], nil)
      expect(store.load("r1")).to eq([response("r1", "Hello"), %w[chat:7]])
      expect(store.load("none")).to be_nil
      expect(store.list("chat:7", now).map { |r| r["id"] }).to eq(%w[r1 r2])
      expect(store.list("user:u1", now + 60)).to eq([])
      expect(store.list("chat:7", now + 60).map { |r| r["id"] }).to eq(%w[r1])
    end

    it "keeps a cancel request" do
      expect(store.cancelled?("r1")).to be(false)
      store.cancel("r1")
      expect(store.cancelled?("r1")).to be(true)
    end
  end

  describe "the endpoint of Dovetail::Rails.app" do
    let(:web) { EndpointServer.new }

    after { web.stop }

    it "serves the cancel of a response under /ai" do
      response = Dovetail::Rails.ai.start(requester: ana)
      request = Net::HTTP::Post.new("/ai", { "Authorization" => "Bearer u2" })
      request.body = JSON.generate(action: "cancel", id: response.id)
      expect(Net::HTTP.start("127.0.0.1", web.port) { |http| http.request(request) }.code).to eq("403")
      request["Authorization"] = "Bearer u1"
      answer = Net::HTTP.start("127.0.0.1", web.port) { |http| http.request(request) }
      expect(answer.code).to eq("200")
      expect(JSON.parse(answer.body).dig("data", "attributes", "state")).to eq("cancelled")
      expect(Net::HTTP.get_response(web.uri("/ai-more")).code).to eq("404")
    end
  end
end
