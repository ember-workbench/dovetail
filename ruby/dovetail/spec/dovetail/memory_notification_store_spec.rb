# frozen_string_literal: true

RSpec.describe Dovetail::MemoryNotificationStore do
  def make(id, at)
    { "type" => "notification", "id" => id,
      "attributes" => { "verb" => "v", "createdAt" => at, "readAt" => nil, "seenAt" => nil, "archivedAt" => nil },
      "relationships" => { "actor" => { "data" => { "type" => "user", "id" => "u" } },
                           "target" => { "data" => { "type" => "note", "id" => "1" } } } }
  end

  it "lists the newest first, in pages" do
    store = described_class.new
    (1..5).each { |i| store.add("u1", make("n#{i}", "2026-12-03T10:00:0#{i}Z")) }
    first = store.list("u1", limit: 2)
    expect(first[:data].map { |n| n["id"] }).to eq(%w[n5 n4])
    second = store.list("u1", limit: 2, before: first[:next])
    expect(second[:data].map { |n| n["id"] }).to eq(%w[n3 n2])
    last = store.list("u1", limit: 2, before: second[:next])
    expect(last[:next]).to be_nil
  end

  it "gives the next page also when the cursor notification left the filter" do
    store = described_class.new
    (1..4).each { |i| store.add("u1", make("n#{i}", "2026-12-03T10:00:0#{i}Z")) }
    expect(store.list("u1", filter: "unread", limit: 2)[:next]).to eq("n3")
    store.update("u1", "n3", "readAt" => "2026-12-03T11:00:00Z")
    page = store.list("u1", filter: "unread", limit: 2, before: "n3")
    expect(page[:data].map { |n| n["id"] }).to eq(%w[n2 n1])
    expect(store.list("u1", before: "nope")).to eq(data: [], next: nil)
  end

  it "filters, counts the unread, and gives copies" do
    store = described_class.new
    store.add("u1", make("n1", "2026-12-03T10:00:01Z"))
    store.add("u1", make("n2", "2026-12-03T10:00:02Z"))
    store.update("u1", "n2", "archivedAt" => "2026-12-03T11:00:00Z")
    expect(store.list("u1", filter: "all")[:data].map { |n| n["id"] }).to eq(%w[n1])
    expect(store.list("u1", filter: "archived")[:data].map { |n| n["id"] }).to eq(%w[n2])
    expect(store.unread_count("u1")).to eq(1)
    store.get("u1", "n1")["attributes"]["verb"] = "changed"
    expect(store.get("u1", "n1")["attributes"]["verb"]).to eq("v")
    expect(store.update("u1", "nope", "readAt" => nil)).to be_nil
  end
end
