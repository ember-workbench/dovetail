# frozen_string_literal: true

module Dovetail
  # The ActionCable channel of Dovetail. Each frame of the protocol is the string field `frame`
  # of the cable data, both ways (ADR 0012). `receive` is its only action.
  #
  # ActionCable runs the actions of a connection on a worker pool, so two frames can arrive in a
  # different order. The client numbers each frame (`seq`, from 1), and the channel runs them in
  # that order (R6). A frame with no number runs at once.
  class Channel < ActionCable::Channel::Base
    # The frames that can wait for a missing number. Over it, the session ends.
    MAX_WAITING = 256

    # The token in the text of a hello frame.
    TOKEN = /"token"\s*:\s*"(?:[^"\\]|\\.)*"/
    private_constant :TOKEN

    # The wire of the session. It is not the channel, because each public method of a channel
    # is an action that a client can call.
    class Sink
      def initialize(channel) = @channel = channel
      def send_text(text) = @channel.__send__(:transmit, { "frame" => text })
      def close(_code, _reason) = @channel.__send__(:stop_all_streams)
      def stream_room(room, &) = @channel.__send__(:dovetail_stream, room, &)
      def stop_room(room) = @channel.__send__(:dovetail_stop, room)
    end

    def receive(data)
      frame = data.is_a?(Hash) ? data["frame"] : nil
      text = frame.is_a?(String) ? frame : ""
      seq = data.is_a?(Hash) ? data["seq"] : nil
      return @session.receive(text) unless seq.is_a?(Integer)

      @order.synchronize { ordered(seq, text) }
    end

    # The callbacks are private: each public method of a channel is an action of the client.
    private

    # ActionCable logs each action with its data. A hello frame has the token of the user, and a
    # `filter_parameters` rule cannot reach into the frame string, so hide the token here (S10).
    def action_signature(action, data)
      frame = data["frame"]
      super(action, frame.is_a?(String) ? data.merge("frame" => frame.gsub(TOKEN, '"token":"[FILTERED]"')) : data)
    end

    def subscribed
      @session = Dovetail::Rails.server.connect(Sink.new(self))
      @order = Mutex.new
      @waiting = {}
      @next_seq = 1
      @room_streams = {}
      @live_lock = Mutex.new
    end

    # Keeps the frame until each frame before it ran, then runs each frame that is ready.
    def ordered(seq, text)
      return if @waiting.nil? || seq < @next_seq

      @waiting[seq] = text
      if @waiting.size > MAX_WAITING
        @waiting = nil
        error = { "type" => "error", "code" => "rate-limited", "message" => "Too many frames out of order." }
        transmit({ "frame" => Protocol.encode(error) })
        return @session.close(1008, "too many frames out of order")
      end
      while (ready = @waiting.delete(@next_seq))
        @next_seq += 1
        @session.receive(ready)
      end
    end

    def unsubscribed
      @session&.closed
    end

    # The stream of one room: if it is live, and the blocks that wait until it is.
    RoomStream = Struct.new(:live, :waiting)
    private_constant :RoomStream

    # Streams the room, as `stream_from` does, and calls `ready` when the subscription is live.
    # `stream_from` gives no such callback: it subscribes later on the event loop, so a broadcast
    # just after the ack of the join did not reach the new member. `ready` runs on the worker
    # pool, as the frames of the stream do.
    #
    # A second join of a room has its stream already. Another subscription would send each frame two
    # times, and a leave stops only one of them.
    def dovetail_stream(room, &ready)
      return if unsubscribed?

      broadcasting = "dovetail:#{room}"
      stream = @room_streams[broadcasting]
      stream ? join_stream(stream, ready) : open_stream(broadcasting, ready)
    end

    def open_stream(broadcasting, ready)
      stream = @room_streams[broadcasting] = RoomStream.new(false, [ready].compact)
      relay = lambda do |message|
        transmit({ "frame" => message["frame"] }) unless message["except"] == @session.id
      end
      handler = worker_pool_stream_handler(broadcasting, relay, coder: ActiveSupport::JSON)
      streams[broadcasting] = handler
      pubsub.subscribe(broadcasting, handler, lambda do
        connection.worker_pool.async_invoke(-> { stream_live(stream) }, :call, connection: connection)
      end)
    rescue StandardError
      # The next join of the room subscribes again.
      @room_streams.delete(broadcasting)
      streams.delete(broadcasting)
      raise
    end

    # Runs the block now, or when the stream is live.
    def join_stream(stream, ready)
      live = @live_lock.synchronize { stream.live || ((stream.waiting << ready) && false) }
      ready.call if live
    end

    def stream_live(stream)
      waiting = @live_lock.synchronize do
        stream.live = true
        stream.waiting
      end
      waiting.each(&:call)
    end

    def dovetail_stop(room)
      @room_streams.delete("dovetail:#{room}")
      stop_stream_from("dovetail:#{room}")
    end
  end
end
