# frozen_string_literal: true

require "digest"

module Dovetail
  module Rails
    # The tiles of `Dovetail::Rails.tiles` in a Rails cache, so the web processes and the job
    # workers see the same tiles. It has the methods of `Dovetail::Tiles::MemoryStore`.
    #
    # The store reads and writes in two steps. Thus `increment` from two processes at the same
    # instant can lose one of the two changes, and two new tiles of one room at the same instant
    # can lose one of them from the list of the room until its next change. For a counter that
    # must be exact, count in the database and give the result to `set`.
    class CacheTileStore
      # `expires_in`: the seconds that a tile with no change stays in the cache. Default: 7 days.
      def initialize(cache, expires_in: 604_800)
        @cache = cache
        @expires_in = expires_in
      end

      def save(tile, rooms)
        id = tile["id"]
        @cache.write(key(id), { "tile" => tile, "rooms" => rooms }, expires_in: @expires_in)
        rooms.each do |room|
          ids = @cache.read(index(room)) || []
          # Each write renews the life of the list, so the list lives as long as its tiles.
          @cache.write(index(room), ids | [id], expires_in: @expires_in)
        end
      end

      def load(id)
        entry = @cache.read(key(id))
        entry && entry.values_at("tile", "rooms")
      end

      def list(room)
        ids = @cache.read(index(room)) || []
        return [] if ids.empty?

        entries = @cache.read_multi(*ids.map { |id| key(id) })
        live = ids.select { |id| entries[key(id)]&.fetch("rooms")&.include?(room) }
        @cache.write(index(room), live, expires_in: @expires_in) if live.size < ids.size
        live.map { |id| entries[key(id)]["tile"] }
      end

      def delete(id) = @cache.delete(key(id))

      private

      def key(id) = "dovetail:tile:#{id}"
      # A room name can have characters that a cache key refuses.
      def index(room) = "dovetail:tiles:#{Digest::SHA256.hexdigest(room)[0, 40]}"
    end
  end
end
