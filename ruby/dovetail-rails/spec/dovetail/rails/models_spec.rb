# frozen_string_literal: true

RSpec.describe "the model concerns" do
  def member(room, token = nil)
    wire = Wire.new
    session = Dovetail::Rails.server.connect(wire)
    hello = { "type" => "hello", "versions" => [1] }
    hello["token"] = token if token
    session.receive(JSON.generate(hello))
    session.receive(JSON.generate({ "type" => "join", "id" => "j", "room" => room }))
    wire.frames.clear
    wire
  end

  it "broadcasts a JSON:API document after a commit, and a delete after a destroy" do
    note = Note.create!(title: "Draft")
    wire = member("note:#{note.id}")
    note.update!(title: "Plan")
    feed = wire.next
    data = feed["ops"].first["document"]["data"]
    expect(data).to include("type" => "note", "id" => note.id.to_s)
    expect(data["attributes"]).to include("title" => "Plan")
    expect(data["attributes"].keys).to include("createdAt", "updatedAt")
    note.destroy!
    expect(wire.next["ops"]).to eq([{ "op" => "delete", "ref" => { "type" => "note", "id" => note.id.to_s } }])
  end

  it "sends only the attributes of the allowlist" do
    comment = Comment.create!(note: Note.create!(title: "Plan"), body: "Hi", author_id: "u1", recipient_id: "u2")
    wire = member("note:#{comment.note_id}")
    comment.update!(body: "Edit")
    expect(wire.next["ops"].first["document"]["data"]["attributes"]).to eq("body" => "Edit")
  end

  it "needs an attributes allowlist or a document block, so it never sends each column" do
    expect { Class.new(Note) { broadcasts_dovetail to: "x" } }.to raise_error(ArgumentError, /attributes/)
    expect { Class.new(Note) { broadcasts_dovetail to: "x", document: ->(_note) { { "data" => nil } } } }.not_to raise_error
  end

  it "sends nothing for a transaction that rolls back" do
    note = Note.create!(title: "Draft")
    wire = member("note:#{note.id}")
    Note.transaction do
      note.update!(title: "Gone")
      raise ActiveRecord::Rollback
    end
    expect(wire.frames).to be_empty
  end

  it "notifies the recipient after the commit of a new record" do
    Dovetail::Rails.configure { |c| c.authenticate = ->(token) { { "id" => token } } }
    note = Note.create!(title: "Plan")
    wire = member("user:u2", "u2")
    comment = Comment.create!(note: note, body: "Hi", author_id: "u1", recipient_id: "u2")
    data = wire.next["ops"].first["document"]["data"]
    expect(data).to include("type" => "notification")
    expect(data["attributes"]).to include("verb" => "commented", "readAt" => nil)
    expect(data["relationships"]).to eq(
      "actor" => { "data" => { "type" => "user", "id" => "u1" } },
      "target" => { "data" => { "type" => "note", "id" => note.id.to_s } }
    )
    comment.update!(body: "Edit")
    expect(wire.frames).to be_empty
  end

  it "notifies through the module API" do
    Dovetail::Rails.configure { |c| c.authenticate = ->(token) { { "id" => token } } }
    wire = member("user:u2", "u2")
    Dovetail::Rails.notify("u2", verb: "mentioned", actor: { "type" => "user", "id" => "u1" },
                                 target: { "type" => "note", "id" => "1" })
    expect(wire.next["ops"].first["document"]["data"]["attributes"]["verb"]).to eq("mentioned")
  end
end
