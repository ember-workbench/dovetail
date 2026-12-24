# frozen_string_literal: true

module Dovetail
  module Rails
    # The members of a room through the pubsub of ActionCable: a session streams
    # `dovetail:<room>`, and a broadcast reaches each member in each process. A member skips the
    # frames of its own session (`except`).
    #
    # A session of `Dovetail::Channel` streams through its channel. A session of the WebSocket
    # or SSE endpoint (ADR 0032) has no channel, so the fanout subscribes it to the pubsub.
    class CableFanout
      # The seconds to wait for the pubsub adapter to confirm a subscription.
      SUBSCRIBE_TIMEOUT = 5

      def initialize
        @handlers = {}
        @lock = Mutex.new
      end

      # Calls the block when the stream of the room is live (ActionCable subscribes later).
      def join(session, room, &ready)
        return session.sink.stream_room(room, &ready) if session.sink.respond_to?(:stream_room)

        handler = lambda do |raw|
          message = ActiveSupport::JSON.decode(raw)
          session.sink.send_text(message["frame"]) unless message["except"] == session.id
        end
        key = [session.id, room]
        joined = @lock.synchronize do
          next true if @handlers.key?(key)

          @handlers[key] = handler
          false
        end
        # A second join of a room has its stream already.
        return ready.call if joined

        subscribe(session, room, handler)
        ready.call
      end

      def leave(session, room)
        return session.sink.stop_room(room) if session.sink.respond_to?(:stop_room)

        handler = @lock.synchronize { @handlers.delete([session.id, room]) }
        pubsub.unsubscribe("dovetail:#{room}", handler) if handler
      end

      def deliver(room, message, except: nil)
        ActionCable.server.broadcast("dovetail:#{room}", { "frame" => Protocol.encode(message), "except" => except })
      end

      private

      # The frame of the join waits here, so the ack goes out before the next frame of the
      # session runs, and after the subscription is live. After a failure, the next join of the
      # room subscribes again.
      def subscribe(session, room, handler)
        live = Concurrent::Event.new
        pubsub.subscribe("dovetail:#{room}", handler, -> { live.set })
        return if live.wait(SUBSCRIBE_TIMEOUT)

        raise "dovetail: the pubsub adapter did not confirm the subscription to #{room}"
      rescue StandardError
        leave(session, room)
        raise
      end

      def pubsub = ActionCable.server.pubsub
    end
  end
end
