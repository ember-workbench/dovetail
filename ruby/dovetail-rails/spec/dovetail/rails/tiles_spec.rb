# frozen_string_literal: true

RSpec.describe "Dovetail::Rails tiles" do
  # A wire in memory: it keeps each frame that the server sends.
  class TileWire
    attr_reader :frames

    def initialize = @frames = []
    def send_text(text) = @frames << JSON.parse(text)
    def close(*) = nil
    def ops = @frames.select { |f| f["type"] == "feed" }.flat_map { |f| f["ops"] }
    def values = ops.filter_map { |op| op.dig("document", "data", "attributes", "value") }
  end

  def member(room, user = "u1")
    wire = TileWire.new
    session = Dovetail::Rails.server.connect(wire)
    session.receive(JSON.generate({ "type" => "hello", "versions" => [1], "token" => user }))
    session.receive(JSON.generate({ "type" => "join", "id" => "j", "room" => room }))
    wire
  end

  before do
    ::Rails.cache.clear
    Dovetail::Rails.configure do |c|
      c.feed_log = Dovetail::MemoryFeedLog.new
      c.authenticate = ->(token) { { "id" => token } }
      c.authorize = ->(*) { true }
      c.tile_throttle = 0
    end
  end

  it "has one board for the process, with the tiles in Rails.cache" do
    expect(Dovetail::Rails.tiles).to be(Dovetail::Rails.tiles)
    Dovetail::Rails.tiles.set("orders", dashboard: "sales", label: "Orders", value: 5)
    tile, rooms = Dovetail::Rails::CacheTileStore.new(::Rails.cache).load("orders")
    expect(tile["attributes"]["value"]).to eq(5)
    expect(rooms).to eq(%w[dashboard:sales])
  end

  it "sends each change of a tile to the members of the dashboard" do
    wire = member("dashboard:sales")
    Dovetail::Rails.tiles.set("orders", dashboard: "sales", label: "Orders", value: 5)
    Dovetail::Rails.tiles.increment("orders", 2)
    expect(wire.values).to eq([5, 7])
    Dovetail::Rails.tiles.remove("orders")
    expect(wire.ops.last).to include("op" => "delete", "ref" => { "type" => "tile", "id" => "orders" })
  end

  it "gives the tiles to a member that joins later, and not the tiles that were removed" do
    Dovetail::Rails.tiles.set("b", dashboard: "sales", label: "B", value: 2, position: 2)
    Dovetail::Rails.tiles.set("a", dashboard: "sales", label: "A", value: 1, position: 1)
    Dovetail::Rails.tiles.set("gone", dashboard: "sales", label: "Gone", value: 0)
    Dovetail::Rails.tiles.remove("gone")
    expect(member("dashboard:sales").values).to eq([1, 2])
    store = Dovetail::Rails::CacheTileStore.new(::Rails.cache)
    expect(store.list("dashboard:sales").map { |tile| tile["id"] }).to contain_exactly("a", "b")
    expect(store.load("gone")).to be_nil
  end

  it "uses the store and the throttle of the configuration" do
    store = Dovetail::Tiles::MemoryStore.new
    Dovetail::Rails.configure do |c|
      c.tile_store = store
      c.tile_throttle = 60
    end
    wire = member("dashboard:sales")
    Dovetail::Rails.tiles.set("orders", dashboard: "sales", label: "Orders", value: 1)
    Dovetail::Rails.tiles.set("orders", value: 2)
    expect(store.load("orders")[0]["attributes"]["value"]).to eq(2)
    expect(wire.values).to eq([1])
    Dovetail::Rails.tiles.flush
    expect(wire.values).to eq([1, 2])
  end
end
