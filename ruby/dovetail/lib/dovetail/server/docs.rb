# frozen_string_literal: true

require_relative "../stores"

module Dovetail
  class Server
    # The updates of the documents: the check of a new update, the store, and the merge.
    #
    # @api private
    class Docs
      # `store` is the `docs` option of the server. `report` gets each error of a hook.
      def initialize(store, merge, validate, report)
        @store = store
        @merge = merge
        @validate = validate
        @report = report
      end

      # Checks an update and stores it. Raises a `Refusal` for one that is not valid or too large.
      def add(session, room, doc, update)
        raise Refusal.new("invalid-message", "The update is not valid.") unless valid?(session, room, doc, update)

        @store.append(room, doc, update)
      rescue TooLarge => e
        raise Refusal.new("too-large", e.message)
      end

      # The updates to send for a step 1: one empty update when the document has none.
      def updates(room, doc)
        updates = @store.load(room, doc)
        return [""] if updates.empty?

        updates.size > 1 && @merge ? merged(updates) : updates
      end

      private

      def valid?(session, room, doc, update)
        return true unless @validate

        @validate.call(update.unpack1("m"), { user: session.user, session: session.id, room: room, doc: doc }) == true
      rescue StandardError => e
        @report.call(e)
        false
      end

      # The updates as one update. One bad stored update must not make the doc unloadable: then it
      # gives them one by one.
      def merged(updates)
        [[@merge.call(updates.map { |update| update.unpack1("m") })].pack("m0")]
      rescue StandardError => e
        @report.call(e)
        updates
      end
    end
  end
end
