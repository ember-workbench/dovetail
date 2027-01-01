# frozen_string_literal: true

require "json"
require "monitor"
require "securerandom"

module Dovetail
  # The server end of one connection. The sink is the wire: it has `send_text(text)` and
  # `close(code, reason)`.
  class Session
    attr_reader :id, :sink, :rooms
    attr_accessor :user, :version

    def initialize(server, sink)
      @server = server
      @sink = sink
      @id = "s-#{SecureRandom.uuid}"
      @rooms = Set.new
      # A Monitor, not a Mutex: a frame can close the session (a bad hello) while it holds it.
      @lock = Monitor.new
      @open = true
      # The feed messages of each room whose snapshot the server reads now.
      @held = {}
      @hold = Monitor.new
    end

    def open? = @open

    # Gives one frame from the wire. The frames of one session run one at a time.
    def receive(text)
      @lock.synchronize { @server.handle(self, text) if @open }
    end

    # Tells the session that the wire closed. It waits for the frame in work, so a join that
    # waits for a hook cannot add the closed session to a room after the leave.
    def closed
      @lock.synchronize do
        next unless @open

        @open = false
        @server.drop(self)
      end
    end

    def send_message(message)
      @hold.synchronize do
        waiting = @held[message["room"]] if message["type"] == "feed"
        waiting ? waiting << message : send_now(message)
      end
    end

    # Sends a message that a fanout has as text, as `send_message` does.
    def send_frame(text)
      @hold.synchronize do
        next send_message(JSON.parse(text)) unless @held.empty?

        @sink.send_text(text) if @open
      end
    end

    # Holds the feed messages of `room` while the block reads the snapshot of the room. The
    # messages that the block gives go out first, then the held ones. Thus a change that comes
    # during the read is not lost under the older snapshot.
    def hold_feed(room)
      # A second join of the same room during the read uses the queue of the first one.
      mine = @hold.synchronize { @held.key?(room) ? false : (@held[room] = []) && true }
      first = yield
    ensure
      @hold.synchronize do
        waiting = mine ? @held.delete(room) : []
        (Array(first) + waiting).each { |message| send_now(message) }
      end
    end

    def send_now(message)
      @sink.send_text(Protocol.encode(message)) if @open
    end

    def close(code, reason)
      @sink.close(code, reason)
      closed
    end
  end
end
