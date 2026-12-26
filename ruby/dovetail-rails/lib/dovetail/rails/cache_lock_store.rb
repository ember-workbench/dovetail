# frozen_string_literal: true

require "digest"

module Dovetail
  module Rails
    # The locks of `Dovetail::Rails.locks` in a Rails cache, so each process sees the same locks.
    # It has the methods of `Dovetail::Locks::MemoryStore`.
    #
    # The first user gets the lock with one atomic cache write (`unless_exist`), so two processes
    # cannot give the lock of a free record to two users. Use a cache that the processes share
    # (Redis, Memcached, Solid Cache). A renew and a take-over read and write in two steps.
    class CacheLockStore
      def initialize(cache)
        @cache = cache
      end

      def take(lock, now, force)
        life = [Time.iso8601(lock["attributes"]["expiresAt"]) - now, 0.001].max
        2.times do
          return lock if @cache.write(key(lock["id"]), lock, unless_exist: true, expires_in: life)

          held = get(lock["id"], now)
          next unless held # Its time ended between the write and the read: try the write again.

          same = Locks.holder(held) == Locks.holder(lock)
          return held unless same || force

          lock = lock.merge("attributes" => lock["attributes"].merge("acquiredAt" => held["attributes"]["acquiredAt"])) if same
          @cache.write(key(lock["id"]), lock, expires_in: life)
          return lock
        end
        @cache.write(key(lock["id"]), lock, expires_in: life)
        lock
      end

      def get(id, now)
        held = @cache.read(key(id))
        return held if Locks.live?(held, now)

        @cache.delete(key(id)) if held
        nil
      end

      def drop(id, holder, now)
        return false unless Locks.holder(get(id, now)) == holder

        @cache.delete(key(id))
        true
      end

      private

      # A record id can have characters that a cache key refuses.
      def key(id) = "dovetail:lock:#{Digest::SHA256.hexdigest(id)[0, 40]}"
    end
  end
end
