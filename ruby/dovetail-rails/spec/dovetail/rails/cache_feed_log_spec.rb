# frozen_string_literal: true

RSpec.describe Dovetail::Rails::CacheFeedLog do
  let(:cache) { ActiveSupport::Cache::MemoryStore.new }

  it "uses the cache a fixed number of times for each append" do
    log = described_class.new(cache, clock: -> { Time.at(0) })
    log.append("r", [{}])
    counts = [2, 50].map do |size|
      calls = 0
      ActiveSupport::Notifications.subscribed(->(*) { calls += 1 }, /cache_\w+\.active_support/) do
        log.append("r", Array.new(size) { |i| { "n" => i } })
      end
      calls
    end
    expect(counts.first).to eq(counts.last)
    expect(log.since("r", 51)).to eq(Array.new(2) { |i| [52 + i, { "n" => 48 + i }] })
  end

  it "gives cursors in order and the ops after a cursor, also from a second log on the same cache" do
    one = described_class.new(cache, clock: -> { Time.at(0) })
    two = described_class.new(cache, clock: -> { Time.at(0) })
    expect(one.cursor("r")).to eq("c0")
    expect(one.append("r", [{ "op" => "a" }])).to eq("c1")
    expect(two.append("r", [{ "op" => "b" }, { "op" => "c" }])).to eq("c3")
    expect(one.cursor("r")).to eq("c3")
    expect(one.since("r", 1)).to eq([[2, { "op" => "b" }], [3, { "op" => "c" }]])
  end

  it "keeps only the last ops of the history, and gives nil for a cursor before them" do
    log = described_class.new(cache, history: 2, clock: -> { Time.at(0) })
    log.append("r", [{ "op" => "a" }, { "op" => "b" }, { "op" => "c" }])
    expect(log.since("r", 1).map(&:first)).to eq([2, 3])
    expect(log.since("r", 0)).to be_nil
  end

  it "starts the cursors at the clock, replays after a cursor, and gives nil when it cannot", :aggregate_failures do
    log = described_class.new(cache, history: 2, clock: -> { Time.at(0.005) })
    expect(log.since("n", 3)).to be_nil
    expect(log.since("n", 0)).to eq([])
    expect(log.append("n", [{ "a" => 1 }, { "a" => 2 }, { "a" => 3 }])).to eq("c5003")
    expect(log.cursor("n")).to eq("c5003")
    expect(log.since("n", 5001)).to eq([[5002, { "a" => 2 }], [5003, { "a" => 3 }]])
    expect(log.since("n", 5000)).to be_nil
    expect(log.since("n", 0)).to be_nil
    expect(log.since("n", 9999)).to be_nil
    cache.delete("dovetail:feed:n:5003")
    expect(log.since("n", 5001)).to be_nil
  end

  it "starts after the cursors of a cleared cache" do
    described_class.new(cache, clock: -> { Time.at(0.005) }).append("n", [{}])
    cache.clear
    log = described_class.new(cache, clock: -> { Time.at(0.006) })
    expect(log.append("n", [{}])).to eq("c6001")
    expect(log.since("n", 5001)).to be_nil
  end
end
