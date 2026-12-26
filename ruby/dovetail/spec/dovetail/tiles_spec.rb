# frozen_string_literal: true

RSpec.describe Dovetail::Tiles::Board do
  # A server that keeps each publish and each remove.
  class TileServer
    attr_reader :feed, :removed, :providers

    def initialize
      @feed = []
      @removed = []
      @providers = []
    end

    def publish(room, document)
      @feed << [room, Marshal.load(Marshal.dump(document["data"]))]
      "c1"
    end

    def remove(room, ref)
      @removed << [room, ref]
      "c1"
    end

    def snapshot(&provider)
      @providers << provider
      -> { @providers.delete(provider) }
    end

    def values = @feed.map { |_room, tile| tile["attributes"]["value"] }
    def snapshot_of(room) = @providers.flat_map { |p| p.call(room, nil) }.map { |d| d["data"] }
  end

  # The part of the OpenTelemetry metrics API that the board uses.
  class TileOtel
    attr_reader :calls

    def initialize = @calls = []
    def meter_provider = self

    def meter(name)
      @calls << [:meter, name]
      self
    end

    def create_gauge(name, description: nil)
      @calls << [:gauge, name, description]
      self
    end

    def record(value, attributes: {}) = @calls << [:record, value, attributes]
  end

  let(:server) { TileServer.new }
  let(:now) { [Time.utc(2026, 12, 11, 9)] }
  let(:timers) { [] }
  let(:options) { {} }
  let(:board) do
    described_class.new(server, clock: -> { now[0] }, throttle: 0, otel: nil,
                                timer: ->(wait, &run) { timers << [wait, run] }, **options)
  end

  it "publishes a new tile to the room of its dashboard" do
    tile = board.set("orders", dashboard: "sales", label: "Orders today", value: 120)
    expect(tile).to eq(
      "type" => "tile", "id" => "orders",
      "attributes" => {
        "label" => "Orders today", "value" => 120, "unit" => nil, "description" => nil, "previous" => nil,
        "series" => [120], "status" => nil, "position" => 0, "updatedAt" => "2026-12-11T09:00:00.000Z"
      }
    )
    expect(server.feed).to eq([["dashboard:sales", tile]])
    expect(Dovetail::Tiles.room("sales")).to eq("dashboard:sales")
    expect { Dovetail::Tiles.room("") }.to raise_error(ArgumentError, /dashboard name/)
  end

  it "needs a label and a room for a new tile, and a value that a tile can have" do
    expect { board.set("orders", dashboard: "sales", value: 1) }.to raise_error(ArgumentError, /label/)
    expect { board.set("orders", label: "Orders", value: 1) }.to raise_error(ArgumentError, /dashboard/)
    expect { board.set("o", dashboard: "s", label: "O", value: Float::NAN) }.to raise_error(ArgumentError, /value/)
    expect { board.set("o", dashboard: "s", label: "O", value: [1]) }.to raise_error(ArgumentError, /value/)
    expect { board.set("o", dashboard: "s", label: "O", status: "red") }.to raise_error(ArgumentError, /status/)
  end

  context "with a short series" do
    let(:options) { { max_series: 3 } }

    it "changes only what a later set gives, and adds each number to the series" do
      board.set("latency", rooms: %w[dashboard:ops team:1], label: "Latency", value: 40, unit: "ms", position: 2)
      now[0] += 1
      [50, 60, 70].each { |value| board.set("latency", value: value) }
      tile = board.set("latency", status: "warn", previous: 45, description: "p95")
      expect(tile["attributes"]).to eq(
        "label" => "Latency", "value" => 70, "unit" => "ms", "description" => "p95", "previous" => 45,
        "series" => [50, 60, 70], "status" => "warn", "position" => 2, "updatedAt" => "2026-12-11T09:00:01.000Z"
      )
      expect(server.feed.last[0]).to eq("team:1")
      expect(server.feed.count { |room, _| room == "dashboard:ops" }).to eq(5)
      expect(board.set("latency", status: nil)["attributes"]["status"]).to be_nil
    end
  end

  it "keeps a text value out of the series" do
    expect(board.set("door", dashboard: "ops", label: "Door", value: "Open")["attributes"])
      .to include("value" => "Open", "series" => [])
    expect(board.set("door", value: 3, sample: false)["attributes"]["series"]).to eq([])
  end

  it "adds to the number of a tile" do
    board.set("orders", dashboard: "sales", label: "Orders", value: 10)
    expect(board.increment("orders")["attributes"]["value"]).to eq(11)
    expect(board.increment("orders", -5)["attributes"]["value"]).to eq(6)
    expect(server.values).to eq([10, 11, 6])
    expect(board.increment("none")).to be_nil
    board.set("door", dashboard: "ops", label: "Door", value: "Open")
    expect { board.increment("door") }.to raise_error(ArgumentError, /number/)
  end

  context "with a throttle" do
    let(:options) { { throttle: 1 } }

    it "sends one message for many changes in a short time, with the last value" do
      board.set("orders", dashboard: "sales", label: "Orders", value: 1)
      board.set("orders", value: 2)
      board.set("orders", value: 3)
      expect(server.values).to eq([1])
      expect(board.get("orders")["attributes"]["value"]).to eq(3)
      expect(timers.map(&:first)).to eq([1])
      now[0] += 1
      timers.shift[1].call
      expect(server.values).to eq([1, 3])
      now[0] += 5
      board.set("orders", value: 4)
      expect(server.values).to eq([1, 3, 4])
    end

    it "sends the changes that wait on flush, and none after stop" do
      board.set("orders", dashboard: "sales", label: "Orders", value: 1)
      board.set("orders", value: 2)
      board.flush
      expect(server.values).to eq([1, 2])
      # The timer of the change that flush sent does nothing.
      timers.shift[1].call
      board.set("orders", value: 3)
      board.stop
      timers.shift[1].call
      expect(server.values).to eq([1, 2])
      expect(server.providers).to be_empty
    end
  end

  it "gives the tiles of a room to a member that joins later, in order" do
    board.set("b", dashboard: "sales", label: "B", value: 1, position: 2)
    board.set("a", dashboard: "sales", label: "A", value: 1, position: 1)
    board.set("c", dashboard: "ops", label: "C", value: 1)
    expect(server.snapshot_of("dashboard:sales").map { |tile| tile["id"] }).to eq(%w[a b])
    expect(board.list("dashboard:ops").map { |tile| tile["id"] }).to eq(%w[c])
  end

  it "removes a tile from its rooms" do
    board.set("orders", rooms: %w[dashboard:sales team:1], label: "Orders", value: 1)
    expect(board.remove("orders")).to be(true)
    ref = { "type" => "tile", "id" => "orders" }
    expect(server.removed).to eq([["dashboard:sales", ref], ["team:1", ref]])
    expect(server.snapshot_of("dashboard:sales")).to eq([])
    expect(board.remove("orders")).to be(false)
  end

  it "shares the tiles of a store between two boards" do
    store = Dovetail::Tiles::MemoryStore.new
    first = described_class.new(server, store: store, throttle: 0, otel: nil)
    other = TileServer.new
    second = described_class.new(other, store: store, throttle: 0, otel: nil)
    first.set("orders", dashboard: "sales", label: "Orders", value: 5)
    expect(second.increment("orders", 2)["attributes"]).to include("label" => "Orders", "value" => 7,
                                                                    "series" => [5, 7])
    expect(other.feed.last[0]).to eq("dashboard:sales")
  end

  context "with OpenTelemetry" do
    let(:otel) { TileOtel.new }
    let(:options) { { otel: otel } }

    it "records each number as a gauge" do
      board.set("orders", dashboard: "sales", label: "Orders today", value: 120)
      board.set("orders", value: 121)
      board.set("door", dashboard: "ops", label: "Door", value: "Open")
      expect(otel.calls).to eq([
        [:meter, "dovetail"], [:gauge, "dovetail.tile.value", "The value of a dashboard tile"],
        [:record, 120, { "dovetail.tile.id" => "orders" }], [:record, 121, { "dovetail.tile.id" => "orders" }]
      ])
    end
  end

  it "works with an OpenTelemetry API that has no metrics" do
    board = described_class.new(server, otel: Object.new, throttle: 0)
    expect(board.set("orders", dashboard: "sales", label: "Orders", value: 1)["id"]).to eq("orders")
  end
end
