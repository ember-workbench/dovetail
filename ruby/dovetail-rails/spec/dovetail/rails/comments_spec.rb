# frozen_string_literal: true

require "net/http"
require "generators/dovetail/comments/comments_generator"
require_relative "../../support/endpoint_server"

# The table of the comments generator.
dir = Dir.mktmpdir
Dovetail::Generators::CommentsGenerator.start(["--quiet"], destination_root: dir)
Dir["#{dir}/db/migrate/*.rb"].each { |file| require file }
CreateDovetailComments.migrate(:up)

RSpec.describe "Dovetail::Rails comments" do
  let(:ana) { { "id" => "u1", "name" => "Ana" } }
  let(:ben) { { "id" => "u2", "name" => "Ben" } }
  let(:note) { Note.create!(title: "Plan") }
  let(:room) { "comments:note:#{note.id}" }

  before do
    Dovetail::Rails::CommentRecord.delete_all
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

  def feeds(wire) = wire.frames.select { |frame| frame["type"] == "feed" }

  it "has one board for the process, with the comments in the database" do
    first = Dovetail::Rails.comments
    expect(Dovetail::Rails.comments).to be(first)
    comment = Dovetail::Rails.comments.create(target: note, author: ana, body: "Looks good")
    expect(comment["relationships"]["target"]["data"]).to eq("type" => "note", "id" => note.id.to_s)
    expect(Dovetail::Rails::CommentRecord.count).to eq(1)
    other = Dovetail::Comments::Board.new(Dovetail::Rails.server, store: Dovetail::Rails::RecordCommentStore.new)
    expect(other.list("type" => "note", "id" => note.id.to_s)).to eq([comment])
    other.stop
  end

  it "keeps the changes of a comment, and gives the comments of a model in order" do
    first = Dovetail::Rails.comments.create(target: note, author: ana, body: "One")
    Dovetail::Rails.comments.create(target: note, author: ben, body: "Two", parent_id: first["id"])
    Dovetail::Rails.comments.create(target: Note.create!(title: "Other"), author: ben, body: "Not here")
    Dovetail::Rails.comments.edit(first["id"], ana, "One, changed")
    expect(Dovetail::Rails.comments.list(note).map { |c| c["attributes"]["body"] }).to eq(["One, changed", "Two"])
    expect(Dovetail::Rails::CommentRecord.count).to eq(3)
  end

  it "takes the moderator rule and the notification switch from the configuration" do
    Dovetail::Rails.config.comment_moderate = ->(user, _comment) { user["id"] == "u2" }
    Dovetail::Rails.config.comment_notify = false
    comment = Dovetail::Rails.comments.create(target: note, author: ana, body: "Hi", mentions: ["u2"])
    expect(Dovetail::Rails.comments.remove(comment["id"], ben)["attributes"]["deletedAt"]).not_to be_nil
    expect(Dovetail::Rails.server.notifications.list("u2")[:data]).to eq([])
  end

  it "notifies the user that a comment mentions" do
    Dovetail::Rails.comments.create(target: note, author: ana, body: "Hi @Ben", mentions: ["u2"])
    notification = Dovetail::Rails.server.notifications.list("u2")[:data].first
    expect(notification["attributes"]).to include("verb" => "mentioned", "body" => "Hi @Ben")
  end

  it "sends a comment to the members of the comment room, and to a member that joins later" do
    wire = member(room)
    Dovetail::Rails.comments.create(target: note, author: ana, body: "Looks good")
    expect(feeds(wire).last["ops"].last["document"]["data"]).to include("type" => "comment")
    late = feeds(member(room))
    expect(late.size).to eq(1)
    expect(late.first["ops"].first["document"]["data"].first["attributes"]["body"]).to eq("Looks good")
  end

  describe "the endpoint of Dovetail::Rails.app" do
    let(:web) { EndpointServer.new }

    # The threads of Puma have other connections, and SQLite in memory has one database for each
    # connection. Thus this spec keeps the comments in memory.
    before { Dovetail::Rails.config.comment_store = Dovetail::Comments::MemoryStore.new }
    after { web.stop }

    def post(token, body)
      request = Net::HTTP::Post.new("/comments", { "Authorization" => "Bearer #{token}" })
      request.body = JSON.generate(body)
      Net::HTTP.start("127.0.0.1", web.port) { |http| http.request(request) }
    end

    it "serves the comments under /comments" do
      response = post("u1", action: "create", target: { type: "note", id: "1" }, body: "First")
      expect(response.code).to eq("200")
      id = JSON.parse(response.body).dig("data", "id")
      expect(JSON.parse(response.body).dig("data", "attributes", "authorName")).to eq("U1")
      expect(post("u2", action: "edit", id: id, body: "Mine").code).to eq("403")
      expect(post("u1", action: "delete", id: id).code).to eq("200")
      expect(Net::HTTP.get_response(web.uri("/comments-more")).code).to eq("404")
    end
  end
end
