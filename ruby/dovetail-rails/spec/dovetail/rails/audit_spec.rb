# frozen_string_literal: true

require "generators/dovetail/audit/audit_generator"

# The tables of the audit generator, and a model for these specs.
dir = Dir.mktmpdir
Dovetail::Generators::AuditGenerator.start(["--quiet"], destination_root: dir)
Dir["#{dir}/db/migrate/*.rb"].each { |file| require file }
CreateDovetailAuditEvents.migrate(:up)
ActiveRecord::Schema.define do
  create_table(:invoices) do |t|
    t.string :number
    t.string :state
    t.string :api_token
    t.integer :team_id
    t.timestamps
  end
  create_table(:drafts) { |t| t.string :title, :body, :owner_id }
end

class Invoice < ActiveRecord::Base
  audits_dovetail
end

class Draft < ActiveRecord::Base
  audits_dovetail only: %i[title], type: "doc", rooms: ->(draft) { ["audit:doc:#{draft.id}", "team:1"] },
                  actor: ->(draft) { { "type" => "user", "id" => draft.owner_id } },
                  metadata: ->(draft) { { "words" => draft.body.to_s.split.size } }
end

RSpec.describe "the audit trail" do
  def events(room) = Dovetail::Rails.audit.list(room).reverse
  def actions(room) = events(room).map { |event| event["attributes"]["action"] }

  before do
    Dovetail::Rails::AuditEventRoomRecord.delete_all
    Dovetail::Rails::AuditEventRecord.delete_all
  end

  it "records a create, an update and a destroy of a model, in the database", :aggregate_failures do
    invoice = Dovetail::Rails.with_actor({ "type" => "user", "id" => "u1" }) do
      Invoice.create!(number: "A-1", state: "draft", team_id: 7)
    end
    room = "audit:invoice:#{invoice.id}"
    invoice.update!(state: "sent")
    invoice.destroy!
    created, updated, deleted = events(room)
    expect(actions(room)).to eq(%w[created updated deleted])
    expect(created["relationships"]).to eq(
      "actor" => { "data" => { "type" => "user", "id" => "u1" } },
      "target" => { "data" => { "type" => "invoice", "id" => invoice.id.to_s } }
    )
    expect(created["attributes"]["changes"]).to include("number" => [nil, "A-1"], "teamId" => [nil, 7])
    expect(created["attributes"]["changes"].keys).not_to include("id", "createdAt", "updatedAt")
    expect(updated["attributes"]["changes"]).to eq("state" => %w[draft sent])
    expect(updated["relationships"]["actor"]["data"]).to be_nil
    expect(deleted["attributes"]["changes"]).to be_nil
    expect(Dovetail::Rails.audit.verify("type" => "invoice", "id" => invoice.id.to_s)).to eq(ok: true, count: 3)
    expect(Dovetail::Rails::AuditEventRecord.count).to eq(3)
  end

  it "takes a record as the actor" do
    user = Note.create!(title: "A user")
    Dovetail::Rails::Current.actor = user
    invoice = Invoice.create!(number: "A-2")
    actor = events("audit:invoice:#{invoice.id}").first["relationships"]["actor"]["data"]
    expect(actor).to eq("type" => "note", "id" => user.id.to_s)
  ensure
    Dovetail::Rails::Current.reset
  end

  it "keeps the value of a secret column out of the events" do
    invoice = Invoice.create!(number: "A-3", api_token: "t0p")
    changes = events("audit:invoice:#{invoice.id}").first["attributes"]["changes"]
    expect(changes["apiToken"]).to eq([Dovetail::Audit::REDACTED] * 2)
    expect(Dovetail::Rails::AuditEventRecord.pluck(:payload).join).not_to include("t0p")
  end

  it "takes the attributes, the type, the rooms, the actor and the metadata of a model" do
    draft = Draft.create!(title: "Plan", body: "two words", owner_id: "u9")
    draft.update!(body: "three words now")
    draft.update!(title: "Plan B")
    room = "audit:doc:#{draft.id}"
    expect(actions(room)).to eq(%w[created updated])
    expect(actions("team:1")).to eq(%w[created updated])
    last = events(room).last
    expect(last["attributes"]).to include("changes" => { "title" => ["Plan", "Plan B"] },
                                          "metadata" => { "words" => 3 })
    expect(last["relationships"]["actor"]["data"]).to eq("type" => "user", "id" => "u9")
  end

  it "records nothing for a transaction that rolls back" do
    Invoice.transaction do
      Invoice.create!(number: "A-4")
      raise ActiveRecord::Rollback
    end
    expect(Dovetail::Rails::AuditEventRecord.count).to eq(0)
  end

  it "sends each event to the members of the room, and the newest events to one that joins later" do
    invoice = Invoice.create!(number: "A-5")
    wire = Wire.new
    session = Dovetail::Rails.server.connect(wire)
    session.receive(JSON.generate({ "type" => "hello", "versions" => [1] }))
    session.receive(JSON.generate({ "type" => "join", "id" => "j", "room" => "audit:invoice:#{invoice.id}" }))
    feeds = wire.frames.select { |frame| frame["type"] == "feed" }
    expect(feeds.first["ops"].first["document"]["data"].map { |e| e["attributes"]["action"] }).to eq(%w[created])
    invoice.update!(state: "paid")
    expect(wire.frames.last["ops"].first["document"]["data"]["attributes"]).to include("action" => "updated", "seq" => 2)
  end

  it "records through the module API" do
    event = Dovetail::Rails.audit.record(action: "approved", target: { type: "invoice", id: 9 })
    expect(event["attributes"]).to include("action" => "approved", "seq" => 1)
  end

  describe Dovetail::Rails::RecordAuditStore do
    let(:store) { described_class.new }
    let(:target) { { "type" => "note", "id" => "1" } }

    def event(id, seq)
      { "type" => "audit-event", "id" => id, "attributes" => { "action" => id, "seq" => seq },
        "relationships" => { "target" => { "data" => target } } }
    end

    it "keeps the chain of a record and the events of each room" do
      store.append(event("a", 1), %w[r1])
      store.append(event("b", 2), %w[r1 r2])
      store.append(event("c", 3), %w[r1])
      expect(store.last(target)["id"]).to eq("c")
      expect(store.last("type" => "note", "id" => "2")).to be_nil
      expect(store.chain(target).map { |e| e["id"] }).to eq(%w[a b c])
      expect(store.list("r1").map { |e| e["id"] }).to eq(%w[c b a])
      expect(store.list("r1", limit: 1, before: "c").map { |e| e["id"] }).to eq(%w[b])
      expect(store.list("r2").map { |e| e["id"] }).to eq(%w[b])
      expect(store.list("r1", before: "none")).to eq([])
    end

    it "refuses a second event at one place of a chain, and keeps none of its rows" do
      store.append(event("a", 1), %w[r1])
      expect { store.append(event("b", 1), %w[r1]) }.to raise_error(Dovetail::Audit::Conflict)
      expect(store.list("r1").map { |e| e["id"] }).to eq(%w[a])
      expect(Dovetail::Rails::AuditEventRoomRecord.count).to eq(1)
    end
  end
end
