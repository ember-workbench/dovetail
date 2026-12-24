# frozen_string_literal: true

require "concurrent"
require "digest"
require_relative "endpoints/reactor"
require_relative "endpoints/connection"
require_relative "endpoints/web_socket_connection"
require_relative "endpoints/sse_connection"

module Dovetail
  module Rails
    # The WebSocket and SSE endpoints of the Rails gem (ADR 0032). They speak the wires of the
    # Node server, so `@dovetail-ts/transport-ws` and `@dovetail-ts/transport-sse` work with
    # Rails. `Dovetail::Rails.app` serves them.
    module Endpoints
      # The limits of the endpoints, next to the limits of the server.
      DEFAULT_LIMITS = { max_connections: 10_000, max_buffered_bytes: 4 * 1024 * 1024, ping_ms: 30_000,
                         hello_timeout_ms: 10_000 }.freeze
      # The seconds between two comment lines of an event stream.
      HEARTBEAT = 15

      class << self
        # Gets each exception of the endpoints that has no client to tell.
        attr_accessor :on_error

        def report(error)
          on_error&.call(error)
        rescue StandardError
          nil
        end
      end

      # The connections of this process, their reactor and their worker pool.
      class Hub
        # The pubsub name for the frames of `POST /sse` when the app runs more than one process.
        SSE_FRAMES = "dovetail:sse"

        attr_reader :reactor, :workers

        # `server` is a proc that gives the Dovetail::Server.
        def initialize(server, workers: 4)
          @server = server
          @reactor = Reactor.new
          @workers = Concurrent::FixedThreadPool.new(workers, name: "dovetail-endpoints")
          @connections = Set.new
          @streams = {}
          @lock = Mutex.new
          @timers = false
        end

        def server = @server.call
        def limits = @limits ||= DEFAULT_LIMITS.merge(server.limits)

        # Runs a block of work of a connection, in the executor of the Rails app: it gives the
        # database connections back, and it loads the code again in development.
        def wrap(&)
          app = ::Rails.application
          app ? app.executor.wrap(&) : yield
        end

        def size = @lock.synchronize { @connections.size }
        def full? = size >= limits[:max_connections]

        def add(connection)
          first_stream = @lock.synchronize do
            @connections << connection
            next false unless connection.is_a?(SseConnection)

            @streams[connection.id] = connection
            @streams.size == 1
          end
          start_timers
          pubsub.subscribe(SSE_FRAMES, sse_frames) if first_stream && shared?
        end

        def remove(connection)
          last_stream = @lock.synchronize do
            @connections.delete(connection)
            next false unless connection.is_a?(SseConnection)

            @streams.delete(connection.id) && @streams.empty?
          end
          pubsub.unsubscribe(SSE_FRAMES, sse_frames) if last_stream && shared?
        end

        # Gives the frame of a `POST /sse` to its stream. Answers the HTTP status.
        def post(id, auth, text)
          return post_to_pubsub(id, auth, text) if shared?

          stream = @lock.synchronize { @streams[id] }
          return 404 unless stream
          return 403 unless stream.auth == auth

          stream.deliver(text)
          202
        end

        # Ends each connection, and stops the threads.
        def stop
          @lock.synchronize { @connections.to_a }.each { |connection| connection.finish(1001, "the server stops") }
          @workers.shutdown
          @workers.wait_for_termination(2)
          @reactor.stop
        end

        private

        def pubsub = ActionCable.server.pubsub

        # Each frame goes through the pubsub, also for a stream of this process. Thus a frame does
        # not go before a frame that the client sent earlier to another process.
        def post_to_pubsub(id, auth, text)
          # The pubsub carries JSON, which must be UTF-8. An empty frame gets the same error from the
          # session as a frame that is not valid.
          text = "" unless text.valid_encoding?
          pubsub.broadcast(SSE_FRAMES, JSON.generate("connection" => id, "auth" => auth, "text" => text))
          202
        end

        # True when the pubsub adapter reaches the other processes of the app. The async,
        # inline and test adapters stay in one process.
        def shared?
          return @shared unless @shared.nil?

          @shared = !pubsub.class.name.to_s.match?(/::(Async|Inline|Test)\z/)
        end

        # The frames of the POSTs of each process. A frame for a stream of another process is
        # not for this one.
        def sse_frames
          @sse_frames ||= lambda do |raw|
            message = JSON.parse(raw)
            stream = @lock.synchronize { @streams[message["connection"]] }
            next unless stream
            # This process cannot answer 403 to the POST of another process, so it ends the
            # stream. The client then connects again, as after a POST that fails.
            next stream.finish(1008, "forbidden") unless message["auth"] == stream.auth

            stream.deliver(message["text"])
          end
        end

        def start_timers
          @lock.synchronize do
            return if @timers

            @timers = true
          end
          @reactor.every(limits[:ping_ms] / 1000.0) { each(WebSocketConnection, &:ping) }
          @reactor.every(HEARTBEAT) { each(SseConnection, &:heartbeat) }
          @reactor.every(1) { close_silent }
        end

        def each(kind, &)
          @lock.synchronize { @connections.grep(kind) }.each(&)
        end

        # A connection that sends no `hello` in time closes with 1008, as on the Node server.
        def close_silent
          limit = Process.clock_gettime(Process::CLOCK_MONOTONIC) - (limits[:hello_timeout_ms] / 1000.0)
          silent = @lock.synchronize { @connections.select { |c| c.opened_at < limit && c.session&.version.nil? } }
          silent.each(&:close_silent)
        end
      end
    end
  end
end
