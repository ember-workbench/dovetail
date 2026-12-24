# frozen_string_literal: true

module Dovetail
  module Rails
    # The store feed of each room in a Rails cache, so the web processes and the cable processes
    # give the same cursors. The cache must have an atomic `increment` (Redis, Memcache, Solid
    # Cache). The cursors are `c<n>`. The first cursor of a room comes from the clock (in
    # microseconds), so a cleared cache never gives an old cursor again (R11).
    class CacheFeedLog
      def initialize(cache, history: 1000, expires_in: 86_400, clock: -> { Time.now })
        @cache = cache
        @history = history
        @expires_in = expires_in
        @clock = clock
      end

      # Adds ops, and gives the cursor after them.
      def append(room, ops)
        start(room) if last(room).zero?
        # Nil when the cache is down. The cursor "c" then gives a `reset` at the next join.
        upto = @cache.increment(key(room, "seq"), ops.size) or return "c"
        first = upto - ops.size + 1
        @cache.write_multi(ops.each_with_index.to_h { |op, i| [key(room, first + i), op] }, expires_in: @expires_in)
        "c#{upto}"
      end

      def cursor(room) = "c#{last(room)}"

      # The entries `[seq, op]` after `seq`, or nil when the cache does not have each of them:
      # the cursor is older than the history, an entry expired, or the cursor comes from before
      # a clear of the cache. Then the join gets `reset`.
      def since(room, seq)
        upto = last(room)
        base = @cache.read(key(room, "base"), raw: true).to_i
        return nil if seq > upto || (seq < base && !seq.zero?)

        from = [seq, base].max + 1
        return nil if upto - from + 1 > @history
        return [] if from > upto

        keys = (from..upto).to_h { |at| [key(room, at), at] }
        found = @cache.read_multi(*keys.keys)
        return nil if found.size < keys.size

        found.map { |name, op| [keys[name], op] }.sort_by(&:first)
      end

      private

      # The first op of a room (or the first after a clear of the cache) starts at the clock.
      def start(room)
        base = (@clock.call.to_r * 1_000_000).floor
        @cache.write(key(room, "base"), base, raw: true, unless_exist: true)
        @cache.write(key(room, "seq"), base, raw: true, unless_exist: true)
      end

      def last(room) = @cache.read(key(room, "seq"), raw: true).to_i
      def key(room, part) = "dovetail:feed:#{room}:#{part}"
    end
  end
end
