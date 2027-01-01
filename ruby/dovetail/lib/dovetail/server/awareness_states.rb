# frozen_string_literal: true

module Dovetail
  class Server
    # The awareness states of the members of each room, with the time of each one.
    #
    # @api private
    class AwarenessStates
      # `timeout`: the seconds that a state lasts with no new one.
      def initialize(timeout, clock)
        @timeout = timeout
        @clock = clock
        @rooms = {}
        @lock = Mutex.new
      end

      def set(room, session_id, state)
        @lock.synchronize { (@rooms[room] ||= {})[session_id] = [state, @clock.call] }
      end

      # Removes a state. Nil when there is none.
      def delete(room, session_id)
        @lock.synchronize do
          states = @rooms[room] or next
          removed = states.delete(session_id)
          @rooms.delete(room) if states.empty?
          removed
        end
      end

      # The room and the session id of each state that is older than the timeout.
      def stale
        limit = @clock.call - @timeout
        @lock.synchronize do
          @rooms.flat_map { |room, states| states.select { |_, (_, at)| at < limit }.map { |id, _| [room, id] } }
        end
      end

      # The rooms with states.
      def size = @lock.synchronize { @rooms.size }
    end
  end
end
