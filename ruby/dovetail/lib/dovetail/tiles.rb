# frozen_string_literal: true

require_relative "resource"
require_relative "telemetry"

module Dovetail
  # Live dashboard tiles: a server sends the numbers of a dashboard to the members of its room.
  # A tile is a `tile` resource in the store feed, so it needs no new message and works on each
  # transport. The app gives each value: the module does not read a database or a metric.
  #
  #   board = Dovetail::Tiles::Board.new(server)
  #   board.set("orders", dashboard: "sales", label: "Orders today", value: 120)
  #   board.increment("orders")
  module Tiles
    TYPE = "tile"
    STATUSES = %w[ok warn critical].freeze
    MAX_SERIES = 120
    # A marker for "this call does not change this attribute", because nil is a value.
    KEEP = Object.new.freeze

    # The room of a dashboard: its tiles go there.
    def self.room(dashboard)
      raise ArgumentError, "Dovetail::Tiles.room needs a dashboard name" if dashboard.to_s.empty?

      "dashboard:#{dashboard}"
    end

    # The tiles in the memory of one process. For one process, and for tests. A store has
    # `save(tile, rooms)`, `load(id)` (gives `[tile, rooms]` or nil), `list(room)` (the tiles
    # of a room) and `delete(id)`.
    class MemoryStore
      def initialize
        @tiles = {}
        @lock = Mutex.new
      end

      def save(tile, rooms)
        copy = Resource.copy([tile, rooms])
        @lock.synchronize { @tiles[tile["id"]] = copy }
      end

      def load(id)
        entry = @lock.synchronize { @tiles[id] }
        Resource.copy(entry)
      end

      def list(room)
        found = @lock.synchronize { @tiles.values.select { |_tile, rooms| rooms.include?(room) } }
        found.map { |tile, _rooms| Resource.copy(tile) }
      end

      def delete(id) = @lock.synchronize { @tiles.delete(id) }
    end

    # Runs a block after a wait, in a thread of this process.
    THREAD_TIMER = lambda do |wait, &run|
      Thread.new do
        sleep(wait)
        run.call
      end
    end

    # The live tiles of a Dovetail server.
    class Board
      # `throttle`: the shortest time in seconds between two messages of one tile; a value that
      # changes more often goes out at the end of the interval. `max_series`: the most points
      # of the series of a tile (120 at most). `store`: with more than one process, a store
      # that the processes share. `timer`: a proc that gets a wait in seconds and a block, and
      # runs the block after the wait (default: a thread). `otel`: the OpenTelemetry API
      # (default: the `OpenTelemetry` module, when the app loaded it). With it, each number is
      # also a point of the gauge `dovetail.tile.value`.
      # skillsaw-exempt CQ-PARAM: Public API. Each parameter is a keyword option.
      def initialize(server, store: MemoryStore.new, clock: -> { Time.now }, throttle: 1, max_series: 60,
                     timer: THREAD_TIMER, otel: :default)
        @server = server
        @store = store
        @clock = clock
        @throttle = throttle
        @max_series = max_series.clamp(0, MAX_SERIES)
        @timer = timer
        @gauge = gauge_of(Telemetry.api(otel))
        @sent = {}
        @lock = Mutex.new
        @stopped = false
        @stop = server.snapshot { |room, _user| list(room).map { |tile| { "data" => tile } } }
      end

      # Makes a tile, or changes one: a later call gives only what changes. Each number is a new
      # point of the series, unless `sample: false`. A new tile needs `label`, and `dashboard`
      # (the tile goes to the room `dashboard:<name>`) or `rooms`.
      # skillsaw-exempt CQ-PARAM: Public API. Each parameter is a keyword field of the tile.
      def set(id, dashboard: nil, rooms: nil, label: nil, value: KEEP, unit: KEEP, description: KEEP,
              previous: KEEP, status: KEEP, position: nil, sample: true)
        id = id.to_s
        check(value, status)
        tile, known = @store.load(id)
        before = tile ? tile["attributes"] : {}
        rooms = rooms_of(rooms, dashboard, known)
        given = { "value" => value, "unit" => unit, "description" => description, "previous" => previous,
                  "status" => status, "position" => position || KEEP }
        tile = resource(id, label_of(label, before), series_of(before, sample ? value : nil),
                        before.merge(given.reject { |_name, one| one.equal?(KEEP) }))
        @store.save(tile, rooms)
        @gauge&.record(value, attributes: { "dovetail.tile.id" => id }) if value.is_a?(Numeric)
        publish_later(tile, rooms)
        Resource.copy(tile)
      end

      # Adds `by` to the number of a tile. Nil when there is no such tile.
      def increment(id, by = 1)
        tile, = @store.load(id.to_s)
        return nil unless tile

        value = tile["attributes"]["value"]
        raise ArgumentError, "dovetail: the value of the tile #{id} is not a number" unless value.is_a?(Numeric)

        set(id, value: value + by)
      end

      # Takes a tile off its rooms. False when there is no such tile.
      def remove(id)
        id = id.to_s
        _tile, rooms = @store.load(id)
        return false unless rooms

        @store.delete(id)
        @lock.synchronize { @sent.delete(id) }
        rooms.each { |room| @server.remove(room, { "type" => TYPE, "id" => id }) }
        true
      end

      def get(id) = @store.load(id.to_s)&.first

      # The tiles of a room, in the order of the dashboard.
      def list(room) = @store.list(room).sort_by { |tile| [tile["attributes"]["position"], tile["id"]] }

      # Sends the changes that wait for the end of their interval, now.
      def flush
        waiting = @lock.synchronize { @sent.values.filter_map { |state| state.delete(:waiting) } }
        waiting.each { |tile, rooms| publish(tile, rooms) }
      end

      # Removes the snapshot provider, and sends no more messages.
      def stop
        @lock.synchronize do
          @stopped = true
          @sent.clear
        end
        @stop.call
      end

      private

      def rooms_of(rooms, dashboard, known)
        rooms = rooms ? Array(rooms).map(&:to_s) : (dashboard && [Tiles.room(dashboard)]) || known
        raise ArgumentError, "dovetail: a new tile needs a dashboard or rooms" if rooms.nil? || rooms.empty?

        rooms
      end

      def label_of(label, before)
        label = (label || before["label"]).to_s
        raise ArgumentError, "dovetail: a new tile needs a label" if label.empty?

        label
      end

      # `attributes`: the ones of the tile before the call, with the ones that the call gives.
      def resource(id, label, series, attributes)
        { "type" => TYPE, "id" => id,
          "attributes" => {
            "label" => label, "value" => attributes["value"], "unit" => attributes["unit"],
            "description" => attributes["description"], "previous" => attributes["previous"], "series" => series,
            "status" => attributes["status"]&.to_s, "position" => attributes["position"] || 0,
            "updatedAt" => Resource.iso(@clock.call)
          } }
      end

      # The points of a tile, with a new one for a number.
      def series_of(before, value)
        series = before["series"].to_a.dup
        series << value if value.is_a?(Numeric)
        series.last(@max_series)
      end

      def check(value, status)
        raise ArgumentError, "dovetail: the value of a tile is a finite number, a text or nil" unless value?(value)
        return if status.equal?(KEEP) || status.nil? || STATUSES.include?(status.to_s)

        raise ArgumentError, "dovetail: the status of a tile is one of #{STATUSES.join(', ')}"
      end

      def value?(value)
        return value.to_f.finite? if value.is_a?(Numeric)

        value.equal?(KEEP) || value.nil? || value.is_a?(String)
      end

      # At most one message of a tile in each interval, and the last value at its end.
      def publish_later(tile, rooms)
        id = tile["id"]
        wait = @lock.synchronize { hold(tile, rooms) }
        return publish(tile, rooms) if wait.nil?
        return if wait == :planned

        @timer.call(wait) do
          waiting = @lock.synchronize { @sent[id]&.delete(:waiting) }
          publish(*waiting) if waiting
        end
      end

      # Keeps the tile for the end of its interval. Gives the seconds to wait, `:planned` when a
      # timer runs for it, or nil when the tile can go out now. The caller has the lock.
      def hold(tile, rooms)
        state = @sent[tile["id"]]
        left = state ? state[:at] + @throttle - @clock.call : 0
        return nil if left <= 0

        planned = state.key?(:waiting)
        state[:waiting] = [tile, rooms]
        planned ? :planned : left
      end

      def publish(tile, rooms)
        @lock.synchronize do
          return if @stopped

          (@sent[tile["id"]] ||= {})[:at] = @clock.call
        end
        Resource.publish(@server, rooms, tile)
      end

      # The gauge of the OpenTelemetry metrics API, when the app has that API.
      def gauge_of(otel)
        return nil unless otel.respond_to?(:meter_provider)

        meter = otel.meter_provider.meter("dovetail")
        return nil unless meter.respond_to?(:create_gauge)

        meter.create_gauge("dovetail.tile.value", description: "The value of a dashboard tile")
      end
    end
  end
end
