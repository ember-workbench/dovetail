# frozen_string_literal: true

require "digest"

module Dovetail
  module Rails
    # The jobs of `Dovetail::Rails.jobs` in a Rails cache, so the web processes and the job
    # workers see the same jobs. It has the methods of `Dovetail::Jobs::MemoryStore`.
    #
    # The list of the jobs of a room is one cache entry, and the store reads and writes it in
    # two steps. Two jobs that start in the same room at the same instant can lose one of them
    # from the list. That job is then absent for a member that joins later, until its next change.
    class CacheJobStore
      # `expires_in`: the seconds that a job with no end stays in the cache.
      def initialize(cache, expires_in: 86_400)
        @cache = cache
        @expires_in = expires_in
      end

      def save(job, rooms, expires_at)
        id = job["id"]
        life = expires_at ? [expires_at - Time.now, 1].max : @expires_in
        @cache.write(key(id), { "job" => job, "rooms" => rooms, "expires_at" => expires_at&.to_f }, expires_in: life)
        rooms.each do |room|
          ids = @cache.read(index(room)) || []
          @cache.write(index(room), ids + [id], expires_in: @expires_in) unless ids.include?(id)
        end
      end

      def load(id)
        entry = @cache.read(key(id))
        entry && entry.values_at("job", "rooms")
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
        live.map { |id| entries[key(id)]["job"] }
      end

      private

      def key(id) = "dovetail:job:#{id}"
      # A room name can have characters that a cache key refuses.
      def index(room) = "dovetail:jobs:#{Digest::SHA256.hexdigest(room)[0, 40]}"
    end
  end
end
