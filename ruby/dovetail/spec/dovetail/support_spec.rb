# frozen_string_literal: true

require "stringio"

RSpec.describe Dovetail::Support do
  # A server that keeps each publish, each guard and each snapshot provider. Tokens are user ids.
  class SupportServer
    attr_reader :feed, :providers, :guards

    USERS = { "u1" => { "id" => "u1", "name" => "Ana" }, "u2" => { "id" => "u2", "name" => "Ben" },
              "a1" => { "id" => "a1", "name" => "Sam", "agent" => true },
              "a2" => { "id" => "a2", "name" => "Kim", "agent" => true } }.freeze

    def initialize
      @feed = []
      @providers = []
      @guards = []
    end

    def publish(room, document)
      @feed << [room, Marshal.load(Marshal.dump(document["data"]))]
      "c1"
    end

    def snapshot(&provider)
      @providers << provider
      -> { @providers.delete(provider) }
    end

    def guard(&rule)
      @guards << rule
      -> { @guards.delete(rule) }
    end

    def authenticate(token) = USERS[token]

    def snapshot_of(room, user = nil)
      @providers.flat_map { |provider| provider.call(room, user) || [] }.flat_map { |document| document["data"] }
    end

    # The rooms that got a resource. It takes the feed.
    def sent = @feed.shift(@feed.size).map { |room, resource| "#{room} #{resource['type']}" }
  end

  AT = "2026-12-11T09:00:00.000Z"

  let(:server) { SupportServer.new }
  let(:time) { [Time.utc(2026, 12, 11, 9)] }
  let(:ids) { Queue.new.tap { |queue| (1..99).each { |n| queue << n } } }
  let(:options) { {} }
  let(:desk) do
    Dovetail::Support::Desk.new(server, clock: -> { time[0] }, id: -> { "x#{ids.pop}" }, otel: nil,
                                agent: ->(user) { user["agent"] == true }, **options)
  end
  let(:ana) { SupportServer::USERS["u1"] }
  let(:ben) { SupportServer::USERS["u2"] }
  let(:sam) { SupportServer::USERS["a1"] }
  let(:kim) { SupportServer::USERS["a2"] }

  def tick(seconds) = time[0] += seconds

  def conversation_of(id, assignee = nil, **attributes)
    { "type" => "support-conversation", "id" => id,
      "attributes" => { "subject" => nil, "state" => "open", "customerName" => "Ana", "assigneeName" => nil,
                        "lastMessage" => "My export is empty", "lastMessageAt" => AT, "waitingOn" => "agent",
                        "customerUnread" => 0, "agentUnread" => 1, "createdAt" => AT, "closedAt" => nil,
                        "traceparent" => nil }.merge(attributes.transform_keys(&:to_s)),
      "relationships" => { "customer" => { "data" => { "type" => "user", "id" => "u1" } },
                           "assignee" => { "data" => assignee && { "type" => "user", "id" => assignee } } } }
  end

  def message_of(id, author, body, conversation: "x1", **attributes)
    { "type" => "support-message", "id" => id,
      "attributes" => { "body" => body, "role" => author["agent"] ? "agent" : "customer", "event" => nil,
                        "authorName" => author["name"], "createdAt" => AT,
                        "traceparent" => nil }.merge(attributes.transform_keys(&:to_s)),
      "relationships" => { "author" => { "data" => { "type" => "user", "id" => author["id"] } },
                           "conversation" => { "data" => { "type" => "support-conversation",
                                                           "id" => conversation } } } }
  end

  def status_of
    yield
    nil
  rescue described_class::Error => e
    e.status
  end

  it "has the types, the limits and the rooms of the contract" do
    expect(described_class::CONVERSATION_TYPE).to eq("support-conversation")
    expect(described_class::MESSAGE_TYPE).to eq("support-message")
    expect(described_class::ACTIONS).to eq(%w[start send close reopen assign read])
    expect([described_class::MAX_BODY, described_class::MAX_SUBJECT]).to eq([5000, 200])
    expect(described_class::INBOX_ROOM).to eq("support-inbox")
    expect(described_class.room("x1")).to eq("support:x1")
    expect { described_class.room("") }.to raise_error(ArgumentError)
    expect(%w[support-inbox support:x1 support-x note:1].map { |room| described_class.room?(room) })
      .to eq([true, true, false, false])
  end

  it "starts a conversation with its first message, for the customer and for the agents" do
    started = desk.start(customer: ana, body: "  My export is empty  ")
    expect(started[:conversation]).to eq(conversation_of("x1"))
    expect(started[:message]).to eq(message_of("x2", ana, "My export is empty"))
    expect(server.feed.map { |room, resource| "#{room} #{resource['id']}" })
      .to eq(["support-inbox x1", "support:x1 x1", "user:u1 x1", "support:x1 x2", "user:u1 x2"])
    expect(desk.conversation("x1")).to eq(started[:conversation])
    expect(desk.messages("x1")).to eq([started[:message]])
    expect(desk.conversation("none")).to be_nil
  end

  it "takes a subject, and refuses a bad body or subject" do
    expect(desk.start(customer: ana, body: "Hi", subject: " Export ")[:conversation]["attributes"]["subject"])
      .to eq("Export")
    expect { desk.start(customer: ben, body: "  ") }.to raise_error(described_class::Error, /empty/)
    expect { desk.start(customer: ben, body: "x" * 5001) }
      .to raise_error(described_class::Error, /5000/) { |error| expect(error.status).to eq(422) }
    expect { desk.start(customer: ben, body: "Hi", subject: "x" * 201) }
      .to raise_error(described_class::Error, /200/)
  end

  it "puts a second start of a customer into the open conversation" do
    desk.start(customer: ana, body: "One")
    again = desk.start(customer: ana, body: "Two", subject: "Other")[:conversation]
    expect(again["id"]).to eq("x1")
    expect(again["attributes"]).to include("subject" => nil, "agentUnread" => 2)
    expect(desk.messages("x1").map { |message| message["attributes"]["body"] }).to eq(%w[One Two])
    desk.close("x1", ana)
    expect(desk.start(customer: ana, body: "Three")[:conversation]["id"]).not_to eq("x1")
  end

  it "sends the message of an agent, gives the conversation to that agent, and counts" do
    desk.start(customer: ana, body: "My export is empty")
    server.sent
    reply = desk.send_message(conversation_id: "x1", author: sam, body: "I will look")
    expect(reply).to eq(message_of("x3", sam, "I will look"))
    expect(desk.conversation("x1"))
      .to eq(conversation_of("x1", "a1", lastMessage: "I will look", waitingOn: "customer", customerUnread: 1,
                                         agentUnread: 0, assigneeName: "Sam"))
    expect(server.sent).to eq(["support-inbox support-conversation", "support:x1 support-conversation",
                               "user:u1 support-conversation", "support:x1 support-message",
                               "user:u1 support-message"])
    desk.send_message(conversation_id: "x1", author: kim, body: "Me too")
    desk.send_message(conversation_id: "x1", author: ana, body: "Thanks")
    expect(desk.conversation("x1")["attributes"])
      .to include("waitingOn" => "agent", "customerUnread" => 0, "agentUnread" => 1, "assigneeName" => "Sam")
  end

  it "keeps only the start of a long message on the conversation" do
    conversation = desk.start(customer: ana, body: "x" * 300)[:conversation]
    expect(conversation["attributes"]["lastMessage"]).to eq("#{'x' * 139}…")
  end

  it "refuses a message of a user that is not in the conversation, and one to a closed conversation" do
    desk.start(customer: ana, body: "Hi")
    expect { desk.send_message(conversation_id: "x1", author: ben, body: "Hi") }
      .to raise_error(described_class::Error, "There is no such conversation") { |e| expect(e.status).to eq(404) }
    expect(status_of { desk.send_message(conversation_id: "none", author: sam, body: "Hi") }).to eq(404)
    desk.close("x1", sam)
    expect { desk.send_message(conversation_id: "x1", author: ana, body: "Hi") }
      .to raise_error(described_class::Error, "The conversation is closed") { |e| expect(e.status).to eq(422) }
  end

  it "closes and opens a conversation again, with a message for each event" do
    desk.start(customer: ana, body: "My export is empty")
    server.sent
    tick(60)
    closed = desk.close("x1", sam)
    expect(closed["attributes"])
      .to include("state" => "closed", "closedAt" => "2026-12-11T09:01:00.000Z", "waitingOn" => nil)
    expect(server.sent).to eq(["support-inbox support-conversation", "support:x1 support-conversation",
                               "user:u1 support-conversation", "support:x1 support-message",
                               "user:u1 support-message"])
    expect(desk.messages("x1")[1])
      .to eq(message_of("x3", sam, "", role: "system", event: "closed", createdAt: "2026-12-11T09:01:00.000Z"))
    expect(desk.close("x1", ana)).to eq(closed)
    expect(server.sent).to eq([])

    open = desk.reopen("x1", ana)
    expect(open["attributes"]).to include("state" => "open", "closedAt" => nil, "waitingOn" => "agent")
    expect(desk.messages("x1")[2]["attributes"])
      .to include("role" => "system", "event" => "reopened", "authorName" => "Ana")
    expect(status_of { desk.close("x1", ben) }).to eq(404)
  end

  it "lets an agent take a conversation, give it to another agent, and give it back" do
    desk.start(customer: ana, body: "Hi")
    mine = desk.assign("x1", sam)
    expect(mine["attributes"]["assigneeName"]).to eq("Sam")
    expect(mine["relationships"]["assignee"]["data"]).to eq("type" => "user", "id" => "a1")
    expect(desk.messages("x1")[1]["attributes"])
      .to include("role" => "system", "event" => "assigned", "authorName" => "Sam")
    hers = desk.assign("x1", sam, to: kim)
    expect(hers["relationships"]["assignee"]["data"]).to eq("type" => "user", "id" => "a2")
    none = desk.assign("x1", kim, to: nil)
    expect(none["relationships"]["assignee"]["data"]).to be_nil
    expect(none["attributes"]["assigneeName"]).to be_nil
    expect(desk.messages("x1").size).to eq(3)
    expect { desk.assign("x1", ana) }
      .to raise_error(described_class::Error, "Only an agent can do this") { |e| expect(e.status).to eq(403) }
    expect { desk.assign("x1", sam, to: ana) }
      .to raise_error(described_class::Error, "The user is not an agent") { |e| expect(e.status).to eq(422) }
  end

  it "sets the count of a side to zero when that side reads" do
    desk.start(customer: ana, body: "Hi")
    desk.send_message(conversation_id: "x1", author: sam, body: "Hello")
    desk.send_message(conversation_id: "x1", author: sam, body: "Are you there?")
    expect(desk.conversation("x1")["attributes"]["customerUnread"]).to eq(2)
    server.sent
    expect(desk.read("x1", ana)["attributes"]["customerUnread"]).to eq(0)
    expect(server.sent.size).to eq(3)
    desk.read("x1", ana)
    desk.read("x1", sam)
    expect(server.sent).to eq([])
    expect(status_of { desk.read("x1", ben) }).to eq(404)
  end

  it "lets only an agent join the rooms of the agents, and no user write to them" do
    desk
    rule = server.guards.first
    expect(rule.call(sam, "support-inbox", "join")).to be(true)
    expect(rule.call(sam, "support:x1", "join")).to be(true)
    expect(rule.call(ana, "support-inbox", "join")).to be(false)
    expect(rule.call(ana, "support:x1", "join")).to be(false)
    expect(rule.call(nil, "support:x1", "join")).to be(false)
    expect(rule.call(sam, "support:x1", "write")).to be(false)
    expect(rule.call(ana, "note:1", "join")).to be_nil
    expect(rule.call(ana, "user:u1", "join")).to be_nil
  end

  context "with no rule for the agents" do
    let(:options) { { agent: nil } }

    it "has no agent until the host gives the rule" do
      desk
      expect(server.guards.first.call(sam, "support-inbox", "join")).to be(false)
      desk.start(customer: ana, body: "Hi")
      expect(status_of { desk.send_message(conversation_id: "x1", author: sam, body: "Hello") }).to eq(404)
    end
  end

  it "gives the state to a member that joins later" do
    desk.start(customer: ana, body: "One")
    desk.close("x1", ana)
    desk.start(customer: ana, body: "Two")
    desk.start(customer: ben, body: "Three")
    ids = ->(resources) { resources.map { |resource| resource["id"] } }
    # The inbox: each conversation, the one with the newest message first.
    expect(ids.call(server.snapshot_of("support-inbox", sam))).to eq(%w[x6 x4 x1])
    # The room of a conversation: the conversation, then its messages.
    expect(ids.call(server.snapshot_of("support:x1", sam))).to eq(%w[x1 x2 x3])
    # The room of a customer: the newest conversation of the customer, then its messages.
    expect(ids.call(server.snapshot_of("user:u1", ana))).to eq(%w[x4 x5])
    expect(server.snapshot_of("user:u9", { "id" => "u9", "name" => "New" })).to eq([])
    expect(server.snapshot_of("user:u1", nil)).to eq([])
    expect(server.snapshot_of("user:u1", ben)).to eq([])
    expect(server.snapshot_of("note:1", ana)).to eq([])
    expect(server.snapshot_of("support:none", sam)).to eq([])
  end

  it "puts the conversation with the newest message first in the inbox, and keeps the inbox size" do
    desk.start(customer: ana, body: "One")
    tick(1)
    desk.start(customer: ben, body: "Two")
    tick(1)
    desk.send_message(conversation_id: "x1", author: ana, body: "More")
    store = described_class::MemoryStore.new
    expect(server.snapshot_of("support-inbox", sam).map { |resource| resource["id"] }).to eq(%w[x1 x3])
    other = described_class::Desk.new(server, store: store, inbox_size: 1, id: -> { "y#{ids.pop}" }, otel: nil)
    other.start(customer: ana, body: "One")
    other.start(customer: ben, body: "Two")
    expect(store.inbox(1).size).to eq(1)
    expect(store.inbox(5).size).to eq(2)
  end

  context "with a short history" do
    let(:options) { { history: 2 } }

    it "gives only the last messages of a long conversation" do
      desk.start(customer: ana, body: "One")
      desk.send_message(conversation_id: "x1", author: ana, body: "Two")
      desk.send_message(conversation_id: "x1", author: ana, body: "Three")
      bodies = server.snapshot_of("support:x1", sam).drop(1).map { |resource| resource["attributes"]["body"] }
      expect(bodies).to eq(%w[Two Three])
      expect(desk.messages("x1").size).to eq(2)
    end
  end

  context "with a host that gets each message" do
    let(:told) { [] }
    let(:errors) { [] }
    let(:options) do
      { on_message: lambda { |message, conversation|
        told << "#{conversation['id']} #{message['attributes']['role']} #{message['attributes']['body']}"
        raise "mail is down" if message["attributes"]["body"] == "Bad"
      }, on_error: ->(error) { errors << error } }
    end

    it "tells the host each message of a person, and keeps the message when the host fails" do
      desk.start(customer: ana, body: "Hi")
      desk.send_message(conversation_id: "x1", author: sam, body: "Bad")
      desk.close("x1", sam)
      expect(told).to eq(["x1 customer Hi", "x1 agent Bad"])
      expect(errors.map(&:message)).to eq(["mail is down"])
      expect(desk.messages("x1").size).to eq(3)
    end
  end

  it "shares the conversations of a store between two servers" do
    store = described_class::MemoryStore.new
    agent = ->(user) { user["agent"] == true }
    first = described_class::Desk.new(SupportServer.new, store: store, id: -> { "x#{ids.pop}" }, agent: agent,
                                                         otel: nil)
    second = described_class::Desk.new(SupportServer.new, store: store, id: -> { "other" }, agent: agent, otel: nil)
    first.start(customer: ana, body: "Hi")
    second.send_message(conversation_id: "x1", author: sam, body: "Hello")
    expect(first.messages("x1").map { |message| message["id"] }).to eq(%w[x2 other])
  end

  it "gives copies, so a change of a result does not change the store" do
    store = described_class::MemoryStore.new
    kept = described_class::Desk.new(server, store: store, id: -> { "x#{ids.pop}" }, otel: nil)
    kept.start(customer: ana, body: "Hi")[:conversation]["attributes"]["state"] = "closed"
    store.messages("x1", 5).first["attributes"]["body"] = "Changed"
    expect(store.conversation("x1")["attributes"]["state"]).to eq("open")
    expect(store.latest("u1")["attributes"]["state"]).to eq("open")
    expect(store.messages("x1", 5).first["attributes"]["body"]).to eq("Hi")
    expect(store.messages("x1", 0)).to eq([])
  end

  it "takes a user that is an object, with the name that the host gives" do
    person = Struct.new(:id, :name, :staff)
    named = described_class::Desk.new(server, id: -> { "x#{ids.pop}" }, otel: nil, agent: lambda(&:staff),
                                              name_of: ->(user) { user.name.upcase })
    started = named.start(customer: person.new(7, "Ana", false), body: "Hi")
    expect(started[:conversation]["relationships"]["customer"]["data"]).to eq("type" => "user", "id" => "7")
    expect(started[:conversation]["attributes"]["customerName"]).to eq("ANA")
    reply = named.send_message(conversation_id: "x1", author: person.new(8, "Sam", true), body: "Hello")
    expect(reply["attributes"]).to include("role" => "agent", "authorName" => "SAM")
    expect(server.snapshot_of("user:7", person.new(7, "Ana", false)).size).to eq(3)
  end

  it "removes the guard and the snapshot provider on stop" do
    desk.stop
    expect(server.guards).to eq([])
    expect(server.providers).to eq([])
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
      propagation.define_singleton_method(:inject) { |carrier| carrier["traceparent"] = "00-abc-def-01" }
      api = Object.new
      api.define_singleton_method(:tracer_provider) { provider }
      api.define_singleton_method(:propagation) { propagation }
      api
    end
    let(:options) { { otel: otel } }

    it "makes a span for each action with ids only, and puts the trace on the resources" do
      started = desk.start(customer: ana, body: "A secret")
      desk.send_message(conversation_id: "x1", author: sam, body: "Another secret")
      expect { desk.send_message(conversation_id: "x1", author: ben, body: "Hi") }
        .to raise_error(described_class::Error, "There is no such conversation")
      expect(started[:conversation]["attributes"]["traceparent"]).to eq("00-abc-def-01")
      expect(started[:message]["attributes"]["traceparent"]).to eq("00-abc-def-01")
      expect(spans).to eq(
        [{ name: "support start",
           attributes: { "dovetail.support.conversation" => "x1", "dovetail.support.role" => "customer" } },
         { name: "support send",
           attributes: { "dovetail.support.conversation" => "x1", "dovetail.support.role" => "agent" } },
         { name: "support send", attributes: { "dovetail.support.conversation" => "x1" } }]
      )
      expect(spans.to_s).not_to include("secret")
    end

    it "makes a span for close, reopen, assign and read" do
      desk.start(customer: ana, body: "Hi")
      desk.close("x1", ana)
      desk.reopen("x1", ana)
      desk.assign("x1", sam)
      desk.read("x1", sam)
      expect(spans.map { |span| span[:name] })
        .to eq(["support start", "support close", "support reopen", "support assign", "support read"])
      expect(spans.flat_map { |span| span[:attributes].keys }.uniq)
        .to eq(%w[dovetail.support.conversation dovetail.support.role])
    end
  end

  describe Dovetail::SupportApp do
    let(:app) { described_class.new(desk) }

    def post(token, body)
      env = { "REQUEST_METHOD" => "POST", "PATH_INFO" => "",
              "rack.input" => StringIO.new(body.is_a?(String) ? body : JSON.generate(body)) }
      env["HTTP_AUTHORIZATION"] = "Bearer #{token}" if token
      status, headers, chunks = app.call(env)
      [status, headers, JSON.parse(chunks.join)]
    end

    it "starts a conversation for the user of the token" do
      status, headers, body = post("u1", action: "start", body: "My export is empty")
      expect([status, headers["content-type"]]).to eq([200, "application/vnd.api+json"])
      expect(body).to eq("data" => conversation_of("x1"),
                         "included" => [message_of("x2", ana, "My export is empty")])
      expect(desk.messages("x1").size).to eq(1)
    end

    it "takes the desk from a proc" do
      lazy = described_class.new(-> { desk })
      env = { "REQUEST_METHOD" => "POST", "HTTP_AUTHORIZATION" => "Bearer u1",
              "rack.input" => StringIO.new(JSON.generate(action: "start", body: "Hi", subject: "Export")) }
      expect(lazy.call(env)[0]).to eq(200)
      expect(desk.conversation("x1")["attributes"]["subject"]).to eq("Export")
    end

    it "sends, reads, closes and opens for the customer" do
      post("u1", action: "start", body: "Hi")
      status, _headers, body = post("u1", action: "send", conversationId: "x1", body: "More")
      expect([status, body["data"]["id"], body["data"]["type"]]).to eq([200, "x3", "support-message"])
      %w[read close reopen].each do |action|
        status, _headers, body = post("u1", action: action, conversationId: "x1")
        expect([status, body["data"]["id"]]).to eq([200, "x1"])
      end
      expect(desk.conversation("x1")["attributes"]["state"]).to eq("open")
    end

    it "lets an agent take a conversation and give it back, but not a customer" do
      post("u1", action: "start", body: "Hi")
      taken = post("a1", action: "assign", conversationId: "x1")[2]
      expect(taken["data"]["relationships"]["assignee"]["data"]).to eq("type" => "user", "id" => "a1")
      back = post("a1", action: "assign", conversationId: "x1", assignee: nil)[2]
      expect(back["data"]["relationships"]["assignee"]["data"]).to be_nil
      status, _headers, body = post("u1", action: "assign", conversationId: "x1")
      expect(status).to eq(403)
      expect(body).to eq("errors" => [{ "status" => "403", "title" => "Only an agent can do this" }])
      expect(post("a1", action: "assign", conversationId: "x1", assignee: "a2")[0]).to eq(400)
    end

    it "answers 404 to a user that is not in the conversation, with no detail" do
      post("u1", action: "start", body: "Hi")
      %w[send read close reopen].each do |action|
        status, _headers, body = post("u2", action: action, conversationId: "x1", body: "Hi")
        expect(status).to eq(404)
        expect(body).to eq("errors" => [{ "status" => "404", "title" => "There is no such conversation" }])
      end
    end

    it "answers 422 with the text of the rule" do
      post("u1", action: "start", body: "Hi")
      post("u1", action: "close", conversationId: "x1")
      status, _headers, body = post("u1", action: "send", conversationId: "x1", body: "More")
      expect(status).to eq(422)
      expect(body).to eq("errors" => [{ "status" => "422", "title" => "The conversation is closed" }])
      expect(post("u2", action: "start", body: "x" * 5001)[2])
        .to eq("errors" => [{ "status" => "422", "title" => "The message has more than 5000 characters" }])
      expect(post("u2", action: "start", body: "Hi", subject: "x" * 201)[2])
        .to eq("errors" => [{ "status" => "422", "title" => "The subject has more than 200 characters" }])
      expect(post("u2", action: "start", body: " ")[2])
        .to eq("errors" => [{ "status" => "422", "title" => "The message is empty" }])
    end

    it "refuses a request that is not valid" do
      expect(post(nil, action: "start", body: "Hi")[0]).to eq(401)
      expect(post("nobody", action: "start", body: "Hi")).to include(401, { "errors" => [{ "status" => "401",
                                                                                           "title" => "Unauthorized" }] })
      expect(post("u1", "{")[0]).to eq(400)
      expect(post("u1", "")[0]).to eq(400)
      expect(post("u1", "[]")[0]).to eq(400)
      expect(post("u1", action: "erase")[0]).to eq(400)
      expect(post("u1", action: "start")[0]).to eq(400)
      expect(post("u1", action: "start", body: "Hi", subject: 5)[0]).to eq(400)
      expect(post("u1", action: "start", body: "Hi", subject: nil)[0]).to eq(400)
      expect(post("u1", action: "send", body: "Hi")[0]).to eq(400)
      expect(post("u1", action: "send", conversationId: "x1")[0]).to eq(400)
      expect(post("u1", action: "close")[0]).to eq(400)
      expect(post("u1", action: "close", conversationId: "")[0]).to eq(400)
      expect(post("u1", action: "start", body: "   ")[0]).to eq(422)
      expect(post("u1", action: "start", body: "x" * 40_000)[0]).to eq(413)
      expect(app.call("REQUEST_METHOD" => "GET", "PATH_INFO" => "")[0]).to eq(405)
      expect(desk.conversation("x1")).to be_nil
    end
  end
end
