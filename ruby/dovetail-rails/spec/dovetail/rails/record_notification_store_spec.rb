# frozen_string_literal: true

RSpec.describe Dovetail::Rails::RecordNotificationStore do
  before { Dovetail::Rails::NotificationRecord.delete_all }

  def make(id, at)
    { "type" => "notification", "id" => id,
      "attributes" => { "verb" => "v", "createdAt" => at, "readAt" => nil, "seenAt" => nil, "archivedAt" => nil },
      "relationships" => { "actor" => { "data" => { "type" => "user", "id" => "u" } },
                           "target" => { "data" => { "type" => "note", "id" => "1" } } } }
  end

  it "lists the newest first, in pages, for one user" do
    store = described_class.new
    (1..5).each { |i| store.add("u1", make("n#{i}", "2026-12-03T10:00:0#{i}Z")) }
    store.add("u2", make("other", "2026-12-03T10:00:09Z"))
    first = store.list("u1", limit: 2)
    expect(first[:data].map { |n| n["id"] }).to eq(%w[n5 n4])
    second = store.list("u1", limit: 2, before: first[:next])
    expect(second[:data].map { |n| n["id"] }).to eq(%w[n3 n2])
    expect(store.list("u1", limit: 2, before: second[:next])).to include(next: nil)
  end

  it "gives the next page also when the cursor notification left the filter" do
    store = described_class.new
    (1..4).each { |i| store.add("u1", make("n#{i}", "2026-12-03T10:00:0#{i}Z")) }
    expect(store.list("u1", filter: "unread", limit: 2)[:next]).to eq("n3")
    store.update("u1", "n3", "readAt" => "2026-12-03T11:00:00Z")
    page = store.list("u1", filter: "unread", limit: 2, before: "n3")
    expect(page[:data].map { |n| n["id"] }).to eq(%w[n2 n1])
  end

  it "changes the read and archived times, filters and counts" do
    store = described_class.new
    store.add("u1", make("n1", "2026-12-03T10:00:01Z"))
    store.add("u1", make("n2", "2026-12-03T10:00:02Z"))
    store.add("u1", make("n3", "2026-12-03T10:00:03Z"))
    expect(store.update("u1", "n1", "readAt" => "2026-12-03T11:00:00Z", "verb" => "x")["attributes"])
      .to include("readAt" => "2026-12-03T11:00:00Z", "verb" => "v")
    store.update("u1", "n2", "archivedAt" => "2026-12-03T11:00:00Z")
    expect(store.list("u1", filter: "unread")[:data].map { |n| n["id"] }).to eq(%w[n3])
    expect(store.list("u1", filter: "archived")[:data].map { |n| n["id"] }).to eq(%w[n2])
    expect(store.unread_count("u1")).to eq(1)
    expect(store.mark_all_read("u1", "2026-12-03T12:00:00Z").map { |n| n["id"] }).to eq(%w[n3])
    expect(store.unread_count("u1")).to eq(0)
    expect(store.update("u2", "n1", "readAt" => nil)).to be_nil
    expect(store.get("u1", "n1")["id"]).to eq("n1")
  end

  context "with two changes at the same time" do
    # The statements of the block, without the schema queries.
    def statements(&)
      found = []
      watch = lambda do |*, payload|
        found << payload[:sql] unless payload[:name] == "SCHEMA"
      end
      ActiveSupport::Notifications.subscribed(watch, "sql.active_record", &)
      found.map { |sql| sql[/\A\w+/].downcase }
    end

    it "locks each row before it reads the times, so no time is lost" do
      store = described_class.new
      times = { "readAt" => nil, "seenAt" => nil, "archivedAt" => nil }
      2.times { |i| store.add("u1", { "id" => "n#{i}", "attributes" => times }) }
      locked = []
      allow_any_instance_of(ActiveRecord::Relation).to receive(:lock).and_wrap_original do |original, *args|
        locked << Dovetail::Rails::NotificationRecord.connection.open_transactions
        original.call(*args)
      end
      expect(statements { store.update("u1", "n0", "readAt" => "2026-12-03T10:00:00Z") }).to eq(%w[begin select update commit])
      expect(statements { store.mark_all_read("u1", "2026-12-03T10:00:00Z") }).to eq(%w[begin select update commit])
      expect(locked).to eq([1, 1])
    end
  end
end
