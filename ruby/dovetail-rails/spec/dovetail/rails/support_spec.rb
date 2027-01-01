# frozen_string_literal: true

require "net/http"
require "generators/dovetail/support/support_generator"
require_relative "../../support/endpoint_server"

# The tables of the support generator.
TABLES = Dir.mktmpdir
Dovetail::Generators::SupportGenerator.start(["--quiet"], destination_root: TABLES)
Dir["#{TABLES}/db/migrate/*.rb"].each { |file| require file }
CreateDovetailSupport.migrate(:up)

RSpec.describe "Dovetail::Rails support" do
  let(:ana) { { "id" => "u1", "name" => "Ana" } }
  let(:ben) { { "id" => "u2", "name" => "Ben" } }
  let(:sam) { { "id" => "a1", "name" => "Sam" } }

  before do
    Dovetail::Rails::SupportMessageRecord.delete_all
    Dovetail::Rails::SupportConversationRecord.delete_all
    Dovetail::Rails.reset!
    Dovetail::Rails.configure do |c|
      c.fanout = Dovetail::LocalFanout.new
      c.feed_log = Dovetail::MemoryFeedLog.new
      c.authenticate = ->(token) { { "id" => token, "name" => token.upcase } }
      c.authorize = ->(*) { true }
      c.support_agent = ->(user) { user["id"].start_with?("a") }
    end
  end

  after { Dovetail::Rails.reset! }

  def member(room, token)
    wire = Wire.new
    session = Dovetail::Rails.server.connect(wire)
    session.receive(JSON.generate({ "type" => "hello", "versions" => [1], "token" => token }))
    session.receive(JSON.generate({ "type" => "join", "id" => "j", "room" => room }))
    wire
  end

  def feeds(wire) = wire.frames.select { |frame| frame["type"] == "feed" }
  def resources(wire) = feeds(wire).flat_map { |feed| feed["ops"].flat_map { |op| [op["document"]["data"]].flatten(1) } }
  def refused?(wire) = wire.frames.any? { |frame| frame["ref"] == "j" && frame["code"] == "forbidden" }

  it "writes the migration of the two tables" do
    files = Dir["#{TABLES}/db/migrate/*_create_dovetail_support.rb"]
    expect(files.size).to eq(1)
    expect(File.read(files.first)).to include("ActiveRecord::Migration[#{ActiveRecord::Migration.current_version}]",
                                              "dovetail_support_conversations", "dovetail_support_messages")
  end

  it "has one desk for the process, with the conversations in the database" do
    first = Dovetail::Rails.support
    expect(Dovetail::Rails.support).to be(first)
    started = Dovetail::Rails.support.start(customer: ana, body: "My export is empty")
    reply = Dovetail::Rails.support.send_message(conversation_id: started[:conversation]["id"], author: sam,
                                                 body: "I will look")
    expect(Dovetail::Rails::SupportConversationRecord.count).to eq(1)
    expect(Dovetail::Rails::SupportMessageRecord.count).to eq(2)
    other = Dovetail::Support::Desk.new(Dovetail::Rails.server, store: Dovetail::Rails::RecordSupportStore.new)
    id = started[:conversation]["id"]
    expect(other.conversation(id)["attributes"])
      .to include("customerName" => "Ana", "assigneeName" => "Sam", "customerUnread" => 1, "agentUnread" => 0)
    expect(other.messages(id)).to eq([started[:message], reply])
    other.stop
  end

  it "takes a model as a user" do
    person = Struct.new(:id, :name)
    started = Dovetail::Rails.support.start(customer: person.new(7, "Ana"), body: "Hi")
    expect(started[:conversation]["relationships"]["customer"]["data"]).to eq("type" => "user", "id" => "7")
    expect(Dovetail::Rails::RecordSupportStore.new.latest("7")).to eq(started[:conversation])
  end

  describe Dovetail::Rails::RecordSupportStore do
    let(:store) { described_class.new }

    def conversation(id, customer, at, last = nil)
      { "type" => "support-conversation", "id" => id,
        "attributes" => { "state" => "open", "createdAt" => at, "lastMessageAt" => last },
        "relationships" => { "customer" => { "data" => { "type" => "user", "id" => customer } } } }
    end

    def message(id, conversation)
      { "type" => "support-message", "id" => id, "attributes" => { "body" => id },
        "relationships" => { "conversation" => { "data" => { "type" => "support-conversation",
                                                             "id" => conversation } } } }
    end

    it "keeps a conversation and its new state in one row" do
      expect(store.conversation("c1")).to be_nil
      store.save_conversation(conversation("c1", "u1", "2026-12-11T09:00:00.000Z"))
      changed = conversation("c1", "u1", "2026-12-11T09:00:00.000Z", "2026-12-11T09:05:00.000Z")
      store.save_conversation(changed)
      expect(store.conversation("c1")).to eq(changed)
      expect(Dovetail::Rails::SupportConversationRecord.count).to eq(1)
    end

    it "gives the newest conversation of a customer" do
      store.save_conversation(conversation("c1", "u1", "2026-12-11T09:00:00.000Z"))
      store.save_conversation(conversation("c2", "u2", "2026-12-11T09:00:00.000Z"))
      store.save_conversation(conversation("c3", "u1", "2026-12-11T09:00:00.000Z"))
      store.save_conversation(conversation("c1", "u1", "2026-12-11T09:00:00.000Z", "2026-12-11T10:00:00.000Z"))
      expect(store.latest("u1")["id"]).to eq("c3")
      expect(store.latest("u2")["id"]).to eq("c2")
      expect(store.latest("u9")).to be_nil
    end

    it "gives the inbox with the newest message first, and not more than the limit" do
      store.save_conversation(conversation("c1", "u1", "2026-12-11T09:00:00.000Z"))
      store.save_conversation(conversation("c2", "u2", "2026-12-11T09:00:00.000Z"))
      store.save_conversation(conversation("c3", "u3", "2026-12-11T09:00:01.000Z"))
      expect(store.inbox(10).map { |found| found["id"] }).to eq(%w[c3 c2 c1])
      store.save_conversation(conversation("c1", "u1", "2026-12-11T09:00:00.000Z", "2026-12-11T09:00:02.000Z"))
      expect(store.inbox(10).map { |found| found["id"] }).to eq(%w[c1 c3 c2])
      expect(store.inbox(2).map { |found| found["id"] }).to eq(%w[c1 c3])
      expect(store.inbox(0)).to eq([])
    end

    it "gives the last messages of a conversation, the oldest first" do
      %w[m1 m2 m3].each { |id| store.add_message(message(id, "c1")) }
      store.add_message(message("m4", "c2"))
      expect(store.messages("c1", 10).map { |found| found["id"] }).to eq(%w[m1 m2 m3])
      expect(store.messages("c1", 2)).to eq([message("m2", "c1"), message("m3", "c1")])
      expect(store.messages("c1", 0)).to eq([])
      expect(store.messages("none", 5)).to eq([])
    end
  end

  it "takes the store and the message hook from the configuration" do
    told = []
    store = Dovetail::Support::MemoryStore.new
    Dovetail::Rails.config.support_store = store
    Dovetail::Rails.config.support_on_message = ->(message, conversation) { told << [message, conversation] }
    started = Dovetail::Rails.support.start(customer: ana, body: "Hi")
    expect(store.conversation(started[:conversation]["id"])).to eq(started[:conversation])
    expect(told).to eq([[started[:message], started[:conversation]]])
    expect(Dovetail::Rails::SupportConversationRecord.count).to eq(0)
  end

  it "gives an error of the message hook to on_error, and keeps the message" do
    errors = []
    Dovetail::Rails.config.on_error = ->(error) { errors << error.message }
    Dovetail::Rails.config.support_on_message = ->(*) { raise "mail is down" }
    started = Dovetail::Rails.support.start(customer: ana, body: "Hi")
    expect(errors).to eq(["mail is down"])
    expect(Dovetail::Rails.support.messages(started[:conversation]["id"]).size).to eq(1)
  end

  it "lets only an agent join the rooms of the agents, from the start of the server" do
    # No code asked for the desk before these members join.
    expect(refused?(member("support-inbox", "u2"))).to be(true)
    expect(refused?(member("support:x1", "u2"))).to be(true)
    expect(refused?(member("support-inbox", "a1"))).to be(false)
    expect(Dovetail::Rails.server.allows?(sam, "support-inbox", "write")).to be(false)
  end

  context "with no rule for the agents" do
    before { Dovetail::Rails.config.support_agent = nil }

    it "keeps the rooms of the agents closed, and has no agent" do
      expect(refused?(member("support-inbox", "a1"))).to be(true)
      started = Dovetail::Rails.support.start(customer: ana, body: "Hi")
      expect { Dovetail::Rails.support.assign(started[:conversation]["id"], sam) }
        .to raise_error(Dovetail::Support::Error, "There is no such conversation")
    end
  end

  it "sends a conversation to the agents and to the customer, and not to another user" do
    inbox = member("support-inbox", "a1")
    customer = member("user:u1", "u1")
    other = member("user:u2", "u2")
    started = Dovetail::Rails.support.start(customer: ana, body: "Hi")
    expect(resources(inbox).map { |resource| resource["id"] }).to eq([started[:conversation]["id"]])
    expect(resources(customer).map { |resource| resource["type"] }).to eq(%w[support-conversation support-message])
    expect(resources(other)).to eq([])
  end

  it "gives the conversations to a member that joins later, with no call of the desk before" do
    store = Dovetail::Rails::RecordSupportStore.new
    desk = Dovetail::Support::Desk.new(Dovetail::Rails.server, store: store)
    started = desk.start(customer: ana, body: "Hi")
    desk.stop
    Dovetail::Rails.reset!
    Dovetail::Rails.configure do |c|
      c.fanout = Dovetail::LocalFanout.new
      c.feed_log = Dovetail::MemoryFeedLog.new
      c.authenticate = ->(token) { { "id" => token } }
      c.support_agent = ->(user) { user["id"] == "a1" }
    end
    expect(resources(member("support-inbox", "a1"))).to eq([started[:conversation]])
    expect(resources(member("user:u1", "u1"))).to eq([started[:conversation], started[:message]])
    expect(resources(member("support:#{started[:conversation]['id']}", "a1")).size).to eq(2)
  end

  it "stops the desk on reset" do
    desk = Dovetail::Rails.support
    allow(desk).to receive(:stop).and_call_original
    Dovetail::Rails.reset!
    expect(desk).to have_received(:stop)
    expect(Dovetail::Rails.support).not_to be(desk)
  end

  describe "the endpoint of Dovetail::Rails.app" do
    let(:web) { EndpointServer.new }

    # The threads of Puma have other connections, and SQLite in memory has one database for each
    # connection. Thus this spec keeps the conversations in memory.
    before { Dovetail::Rails.config.support_store = Dovetail::Support::MemoryStore.new }
    after { web.stop }

    def post(token, body)
      request = Net::HTTP::Post.new("/support", { "Authorization" => "Bearer #{token}" })
      request.body = JSON.generate(body)
      Net::HTTP.start("127.0.0.1", web.port) { |http| http.request(request) }
    end

    it "serves the support chat under /support", :aggregate_failures do
      response = post("u1", action: "start", body: "My export is empty")
      expect(response.code).to eq("200")
      expect(response["content-type"]).to eq("application/vnd.api+json")
      started = JSON.parse(response.body)
      id = started.dig("data", "id")
      expect(started.dig("data", "attributes", "customerName")).to eq("U1")
      expect(started["included"].map { |message| message["attributes"]["body"] }).to eq(["My export is empty"])
      expect(post("a1", action: "send", conversationId: id, body: "I will look").code).to eq("200")
      expect(post("u2", action: "read", conversationId: id).code).to eq("404")
      expect(post("u1", action: "assign", conversationId: id).code).to eq("403")
      expect(post("u1", action: "close", conversationId: id).code).to eq("200")
      expect(post("u1", action: "send", conversationId: id, body: "More").code).to eq("422")
      expect(Net::HTTP.get_response(web.uri("/support")).code).to eq("405")
      expect(Net::HTTP.get_response(web.uri("/support-more")).code).to eq("404")
    end
  end
end
