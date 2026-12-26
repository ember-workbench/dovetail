# frozen_string_literal: true

require "stringio"

RSpec.describe Dovetail::Comments do
  # A server that keeps each publish and each notification. Tokens are user ids.
  class CommentServer
    attr_reader :feed, :providers, :notified
    attr_accessor :forbidden

    USERS = { "u1" => { "id" => "u1", "name" => "Ana" }, "u2" => { "id" => "u2", "name" => "Ben" },
              "u3" => { "id" => "u3", "name" => "Cy" } }.freeze

    def initialize
      @feed = []
      @providers = []
      @notified = []
      @forbidden = []
    end

    def publish(room, document)
      @feed << [room, Marshal.load(Marshal.dump(document["data"]))]
      "c1"
    end

    def notify(user_id, **payload) = @notified << [user_id, payload]

    def snapshot(&provider)
      @providers << provider
      -> { @providers.delete(provider) }
    end

    def authenticate(token) = USERS[token]
    def allows?(user, room, action) = !@forbidden.include?([user && user["id"], room, action])
    def snapshot_of(room) = @providers.flat_map { |p| p.call(room, nil) || [] }.flat_map { |d| d["data"] }
  end

  let(:server) { CommentServer.new }
  let(:time) { [Time.utc(2026, 12, 11, 9)] }
  let(:ids) { Queue.new.tap { |queue| (1..99).each { |n| queue << n } } }
  let(:options) { {} }
  let(:comments) do
    Dovetail::Comments::Board.new(server, clock: -> { time[0] }, id: -> { "c#{ids.pop}" }, otel: nil, **options)
  end
  let(:note) { { "type" => "note", "id" => "1" } }
  let(:ana) { CommentServer::USERS["u1"] }
  let(:ben) { CommentServer::USERS["u2"] }
  let(:cy) { CommentServer::USERS["u3"] }

  def tick(seconds) = time[0] += seconds

  def comment_of(id, author, body, parent: nil, **attributes)
    { "type" => "comment", "id" => id,
      "attributes" => { "body" => body, "createdAt" => "2026-12-11T09:00:00.000Z", "editedAt" => nil,
                        "deletedAt" => nil, "resolvedAt" => nil, "authorName" => author["name"], "mentions" => [],
                        "traceparent" => nil }.merge(attributes.transform_keys(&:to_s)),
      "relationships" => { "author" => { "data" => { "type" => "user", "id" => author["id"] } },
                           "target" => { "data" => note },
                           "parent" => { "data" => parent && { "type" => "comment", "id" => parent } } } }
  end

  it "has a type, a limit and a room for each record" do
    expect(described_class::TYPE).to eq("comment")
    expect(described_class::MAX_BODY).to eq(10_000)
    expect(described_class.room(note)).to eq("comments:note:1")
    expect { described_class.room("type" => "", "id" => "1") }.to raise_error(ArgumentError)
  end

  it "stores a comment and sends it to the comment room of the record" do
    comment = comments.create(target: note, author: ana, body: "  Looks good  ")
    expect(comment).to eq(comment_of("c1", ana, "Looks good"))
    expect(server.feed).to eq([["comments:note:1", comment]])
    expect(comments.list(note)).to eq([comment])
  end

  it "refuses an empty body, and a body that is too long" do
    expect { comments.create(target: note, author: ana, body: "   ") }.to raise_error(described_class::Error, /empty/)
    expect { comments.create(target: note, author: ana, body: "x" * 10_001) }
      .to raise_error(described_class::Error, /10000/) { |error| expect(error.status).to eq(422) }
  end

  it "puts a reply in the thread of its parent, and a reply to a reply in the same thread" do
    comments.create(target: note, author: ana, body: "First")
    reply = comments.create(target: note, author: ben, body: "Yes", parent_id: "c1")
    expect(reply["relationships"]["parent"]["data"]).to eq("type" => "comment", "id" => "c1")
    deep = comments.create(target: note, author: ana, body: "Ok", parent_id: "c2")
    expect(deep["relationships"]["parent"]["data"]).to eq("type" => "comment", "id" => "c1")
    expect { comments.create(target: note, author: ana, body: "x", parent_id: "none") }
      .to raise_error(described_class::Error, /parent/)
    expect { comments.create(target: { type: "note", id: "2" }, author: ana, body: "x", parent_id: "c1") }
      .to raise_error(described_class::Error, /parent/)
  end

  it "lets the author change the body, and no other user" do
    comments.create(target: note, author: ana, body: "First")
    tick(60)
    edited = comments.edit("c1", ana, "First, with a fix")
    expect(edited).to eq(comment_of("c1", ana, "First, with a fix", editedAt: "2026-12-11T09:01:00.000Z"))
    expect(server.feed.last[1]).to eq(edited)
    expect { comments.edit("c1", ben, "Mine") }
      .to raise_error(described_class::Error, /author/) { |error| expect(error.status).to eq(403) }
    expect { comments.edit("none", ana, "x") }
      .to raise_error(described_class::Error, /no such comment/) { |error| expect(error.status).to eq(404) }
    expect { comments.edit("c1", ana, " ") }.to raise_error(described_class::Error, /empty/)
  end

  it "deletes a comment: the body goes, and the comment keeps its place" do
    comments.create(target: note, author: ana, body: "A secret", mentions: ["u2"])
    tick(1)
    expect { comments.remove("c1", ben) }.to raise_error(described_class::Error, /author/)
    deleted = comments.remove("c1", ana)
    expect(deleted["attributes"]).to include("body" => "", "mentions" => [], "deletedAt" => "2026-12-11T09:00:01.000Z")
    expect(server.feed.last[1]).to eq(deleted)
    expect { comments.edit("c1", ana, "Again") }.to raise_error(described_class::Error, /deleted/)
  end

  context "with a moderator" do
    let(:options) { { can_moderate: ->(user, _comment) { user["id"] == "u3" } } }

    it "lets the moderator delete the comment of another user" do
      comments.create(target: note, author: ana, body: "First")
      expect { comments.remove("c1", ben) }.to raise_error(described_class::Error, /author/)
      expect(comments.remove("c1", cy)["attributes"]["deletedAt"]).not_to be_nil
    end
  end

  it "resolves and opens a thread at its first comment" do
    comments.create(target: note, author: ana, body: "First")
    comments.create(target: note, author: ben, body: "Reply", parent_id: "c1")
    tick(5)
    expect(comments.resolve("c1", ben)["attributes"]["resolvedAt"]).to eq("2026-12-11T09:00:05.000Z")
    expect(comments.reopen("c1", ana)["attributes"]["resolvedAt"]).to be_nil
    expect { comments.resolve("c2", ana) }.to raise_error(described_class::Error, /first comment/)
  end

  it "notifies the users that a comment mentions, and the author of the thread of a reply" do
    comments.create(target: note, author: ana, body: "Hi @Ben", mentions: %w[u2 u1 u2])
    expect(server.notified).to eq([["u2", { verb: "mentioned", actor: { "type" => "user", "id" => "u1" }, target: note,
                                            attributes: { "body" => "Hi @Ben", "commentId" => "c1",
                                                          "actorName" => "Ana" } }]])
    server.notified.clear
    comments.create(target: note, author: cy, body: "Yes @Ben", parent_id: "c1", mentions: ["u2"])
    expect(server.notified.map { |user, payload| [user, payload[:verb]] }).to eq([%w[u2 mentioned], %w[u1 replied]])
    server.notified.clear
    comments.create(target: note, author: ana, body: "Me again", parent_id: "c1")
    expect(server.notified).to eq([])
  end

  context "with notifications off" do
    let(:options) { { notify: false } }

    it "sends no notification" do
      comments.create(target: note, author: ana, body: "Hi", mentions: ["u2"])
      expect(server.notified).to eq([])
    end
  end

  it "gives the comments of a record to a member that joins its room, the oldest first" do
    comments.create(target: note, author: ana, body: "One")
    tick(1)
    comments.create(target: note, author: ben, body: "Two")
    comments.create(target: { type: "note", id: 2 }, author: ben, body: "Other")
    expect(server.snapshot_of("comments:note:1").map { |c| c["attributes"]["body"] }).to eq(%w[One Two])
    expect(server.snapshot_of("comments:note:9")).to eq([])
    expect(server.snapshot_of("notes")).to eq([])
    comments.stop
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
      propagation.define_singleton_method(:inject) { |carrier| carrier["traceparent"] = "00-aaaa-bbbb-01" }
      api = Object.new
      api.define_singleton_method(:tracer_provider) { provider }
      api.define_singleton_method(:propagation) { propagation }
      api
    end
    let(:options) { { otel: otel } }

    it "keeps the trace of the request on the comment, and makes a span with ids only" do
      expect(comments.create(target: note, author: ana, body: "A secret")["attributes"]["traceparent"])
        .to eq("00-aaaa-bbbb-01")
      comments.remove("c1", ana)
      ids = { "dovetail.comment.id" => "c1", "dovetail.comment.target" => "note:1" }
      expect(spans).to eq([{ name: "comment create", attributes: ids }, { name: "comment delete", attributes: ids }])
    end
  end

  describe Dovetail::CommentsApp do
    let(:app) { described_class.new(comments) }

    def post(token, body)
      env = { "REQUEST_METHOD" => "POST", "PATH_INFO" => "",
              "rack.input" => StringIO.new(body.is_a?(String) ? body : JSON.generate(body)) }
      env["HTTP_AUTHORIZATION"] = "Bearer #{token}" if token
      status, headers, chunks = app.call(env)
      [status, headers, JSON.parse(chunks.join)]
    end

    it "writes, changes, resolves and deletes a comment for the user of the token" do
      status, headers, body = post("u1", action: "create", target: note, body: "First")
      expect([status, headers["content-type"]]).to eq([200, "application/vnd.api+json"])
      expect(body).to eq("data" => comment_of("c1", ana, "First"))
      expect(post("u2", action: "create", target: note, body: "Re", parentId: "c1")[2]["data"]["id"]).to eq("c2")
      expect(post("u1", action: "edit", id: "c1", body: "Second")[2]["data"]["attributes"]["body"]).to eq("Second")
      expect(post("u2", action: "resolve", id: "c1")[0]).to eq(200)
      expect(post("u2", action: "reopen", id: "c1")[0]).to eq(200)
      expect(post("u1", action: "delete", id: "c1")[2]["data"]["attributes"]["body"]).to eq("")
    end

    it "answers 403 to a user that is not the author, and 404 for no comment" do
      post("u1", action: "create", target: note, body: "First")
      status, _headers, body = post("u2", action: "edit", id: "c1", body: "Mine")
      expect(status).to eq(403)
      expect(body).to eq("errors" => [{ "status" => "403", "title" => "Only the author can change this comment" }])
      expect(post("u2", action: "delete", id: "c1")[0]).to eq(403)
      expect(post("u1", action: "edit", id: "none", body: "x")[0]).to eq(404)
    end

    it "refuses a request with no user, and a user that cannot write to the comment room" do
      server.forbidden = [["u2", "comments:note:1", "write"]]
      expect(post(nil, action: "create", target: note, body: "x")[0]).to eq(401)
      expect(post("bad", action: "create", target: note, body: "x")[0]).to eq(401)
      expect(post("u2", action: "create", target: note, body: "x")[0]).to eq(403)
      expect(post("u1", action: "create", target: note, body: "x")[0]).to eq(200)
      expect(post("u2", action: "resolve", id: "c1")[0]).to eq(403)
    end

    it "refuses a request that is not valid" do
      expect(post("u1", "{")[0]).to eq(400)
      expect(post("u1", action: "shout", target: note, body: "x")[0]).to eq(400)
      expect(post("u1", action: "create", target: { type: "note" }, body: "x")[0]).to eq(400)
      expect(post("u1", action: "create", target: note)[0]).to eq(400)
      expect(post("u1", action: "create", target: note, body: "x", mentions: "u2")[0]).to eq(400)
      expect(post("u1", action: "edit", body: "x")[0]).to eq(400)
      expect(post("u1", action: "create", target: note, body: "  ")[0]).to eq(422)
      expect(post("u1", action: "create", target: note, body: "x" * 50_000)[0]).to eq(413)
      expect(post("u1", action: "create", target: note, body: "x", parentId: "none")[0]).to eq(422)
      expect(app.call("REQUEST_METHOD" => "GET", "PATH_INFO" => "")[0]).to eq(405)
    end
  end
end
