# frozen_string_literal: true

module Dovetail
  module Rails
    module Endpoints
      # One hijacked socket: the write buffer, the frames that wait for the worker pool, and the
      # end of the connection. `WebSocketConnection` and `SseConnection` give the wire format.
      #
      # It is also the sink of the session (`send_text` and `close`). It has no `stream_room`,
      # so `CableFanout` subscribes it to the pubsub of ActionCable itself.
      class Connection
        READ_BYTES = 16_384
        # The seconds that the end of a connection waits for the client to read the last bytes.
        LINGER = 5

        attr_reader :io, :session, :opened_at
        attr_accessor :monitor

        def initialize(hub, io)
          @hub = hub
          @io = io
          @out = String.new(encoding: Encoding::BINARY)
          @out_lock = Mutex.new
          @inbox = []
          @inbox_lock = Mutex.new
          @draining = false
          @ended = false
          @close_after_flush = false
          @opened_at = Process.clock_gettime(Process::CLOCK_MONOTONIC)
        end

        # Starts the session, and gives the socket to the reactor.
        def start
          @session = @hub.server.connect(self)
          @hub.add(self)
          @hub.reactor.attach(self)
        end

        def pending? = @out_lock.synchronize { !@out.empty? }

        # Called by the reactor: the socket has bytes, or it closed.
        def readable
          data = @io.read_nonblock(READ_BYTES, exception: false)
          return if data == :wait_readable
          return finish(1006, "the socket closed", clean: false) if data.nil?

          received(data)
        rescue IOError, SystemCallError
          finish(1006, "the socket closed", clean: false)
        end

        # Called by the reactor: the socket takes bytes.
        def writable
          return unless write_out

          @monitor.interests = :r if @monitor && !@monitor.closed?
          @hub.reactor.detach(self) if @close_after_flush
        rescue IOError, SystemCallError
          finish(1006, "the socket closed", clean: false)
        end

        # Gives one frame of the client to the session, after the frames before it.
        def deliver(text)
          run_in_order { @session.receive(text) }
        end

        # Ends a session with no `hello`. It runs after the frames that wait, so a hello that a slow
        # hook checks still counts, and the reactor does not wait for the hook.
        def close_silent
          run_in_order { @session.close(1008, "no hello") if @session.version.nil? }
        end

        # Ends the connection: the session closes after the frames that wait, and the socket
        # closes after the bytes that wait (or at once, when the socket is dead).
        def finish(_code, _reason, clean: true)
          return if @ended

          @ended = true
          @hub.remove(self)
          run_in_order { @session.closed }
          if clean
            @close_after_flush = true
            @hub.reactor.flush(self)
            # A client that does not read must not keep the socket open.
            @hub.reactor.after(LINGER) { @hub.reactor.detach(self) }
          else
            @hub.reactor.detach(self)
          end
        end

        def ended? = @ended

        private

        # Writes the bytes that the socket takes. True when no byte waits.
        def write_out
          @out_lock.synchronize do
            written = @out.empty? ? 0 : @io.write_nonblock(@out, exception: false)
            @out = @out.byteslice(written..) if written.is_a?(Integer)
            @out.empty?
          end
        end

        # Adds bytes to the write buffer. A client that does not read must not fill the memory
        # of the server: over `max_buffered_bytes`, the connection ends.
        def write(bytes)
          over = @out_lock.synchronize do
            @out << bytes.b
            @out.bytesize > @hub.limits[:max_buffered_bytes]
          end
          return finish(1013, "too slow", clean: false) if over

          @hub.reactor.flush(self)
        end

        # Runs the blocks of one connection one at a time, in order, on the worker pool.
        def run_in_order(&block)
          @hub.workers.post { drain } if enqueue(block)
        end

        # Adds a block. True when no worker runs the blocks of this connection now.
        def enqueue(block)
          @inbox_lock.synchronize do
            @inbox << block
            idle = !@draining
            @draining = true
            idle
          end
        end

        def drain
          while (block = next_block)
            run(block)
          end
        end

        # The next block, or nil when none waits. After a nil, the next `enqueue` asks for a worker.
        def next_block
          @inbox_lock.synchronize { @inbox.shift.tap { |found| @draining = false if found.nil? } }
        end

        def run(block)
          @hub.wrap(&block)
        rescue StandardError => e
          Endpoints.report(e)
        end
      end
    end
  end
end
