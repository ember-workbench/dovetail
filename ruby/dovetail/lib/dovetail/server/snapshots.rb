# frozen_string_literal: true

module Dovetail
  class Server
    # The snapshot providers of the modules: the state of a room now, for a member that joins.
    #
    # @api private
    class Snapshots
      def initialize(on_error)
        @on_error = on_error
        @providers = []
      end

      # Adds a provider. Gives a proc that removes it.
      def add(&provider)
        @providers << provider
        -> { @providers.delete(provider) }
      end

      def empty? = @providers.empty?

      # The documents of each provider. A provider that raises gives none.
      def documents(room, user)
        @providers.dup.flat_map do |provider|
          Array(provider.call(room, user))
        rescue StandardError => e
          @on_error&.call(e)
          []
        end
      end
    end
  end
end
