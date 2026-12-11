# frozen_string_literal: true

require "digest"

module Dovetail
  module Rails
    # The responses of `Dovetail::Rails.ai` in a Rails cache, so the web processes and the job
    # workers see the same responses and the same cancel requests. It has the methods of
    # `Dovetail::Ai::MemoryStore`.
    #
    # The list of the responses of a room is one cache entry, and the store reads and writes it
    # in two steps. Two responses that start in the same room at the same instant can lose one
    # of them from the list. That response is then absent for a member that joins later.
    class CacheAiStore
      # `expires_in`: the seconds that a response with no end stays in the cache.
      def initialize(cache, expires_in: 3600)
        @cache = cache
        @expires_in = expires_in
      end

      def save(response, rooms, expires_at)
        id = response["id"]
        life = expires_at ? [expires_at - Time.now, 1].max : @expires_in
        entry = { "response" => response, "rooms" => rooms, "expires_at" => expires_at&.to_f }
        @cache.write(key(id), entry, expires_in: life)
        rooms.each do |room|
          ids = @cache.read(index(room)) || []
          @cache.write(index(room), ids + [id], expires_in: @expires_in) unless ids.include?(id)
        end
      end

      def load(id)
        entry = @cache.read(key(id))
        entry && entry.values_at("response", "rooms")
      end

      def list(room, now)
        ids = @cache.read(index(room)) || []
        return [] if ids.empty?

        entries = @cache.read_multi(*ids.map { |id| key(id) })
        live = ids.select do |id|
          entry = entries[key(id)]
          next false unless entry
          next true unless entry["expires_at"] && entry["expires_at"] <= now.to_f

          @cache.delete(key(id))
          false
        end
        @cache.write(index(room), live, expires_in: @expires_in) if live.size < ids.size
        live.map { |id| entries[key(id)]["response"] }
      end

      def cancel(id) = @cache.write(flag(id), true, expires_in: @expires_in)
      def cancelled?(id) = @cache.read(flag(id)) == true

      private

      # An id can have characters that a cache key refuses.
      def key(id) = "dovetail:ai:#{Digest::SHA256.hexdigest(id)[0, 40]}"
      def flag(id) = "dovetail:ai-cancel:#{Digest::SHA256.hexdigest(id)[0, 40]}"
      def index(room) = "dovetail:ais:#{Digest::SHA256.hexdigest(room)[0, 40]}"
    end
  end
end
