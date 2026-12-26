# frozen_string_literal: true

require_relative "../protocol"
require_relative "../resource"

module Dovetail
  class Server
    # Who can join and write each room: the rule of the per-user rooms, then the room guards of
    # the modules, then the `authorize` hook of the host.
    #
    # @api private
    class RoomRules
      def initialize(authorize)
        @authorize = authorize
        @guards = []
      end

      # Adds a room guard. Gives a proc that removes it.
      def add(&rule)
        @guards << rule
        -> { @guards.delete(rule) }
      end

      def allow?(user, room, action)
        return false if Protocol.user_room?(room) && !own_room?(user, room)

        @guards.dup.each do |rule|
          decided = rule.call(user, room, action)
          return decided == true unless decided.nil?
        end
        @authorize.nil? || @authorize.call(user, room, action) == true
      end

      private

      def own_room?(user, room) = !user.nil? && room == Protocol.user_room(Resource.user_id(user))
    end
  end
end
