# frozen_string_literal: true

require "nio"

module Dovetail
  module Rails
    module Endpoints
      # One thread that reads and writes the sockets of the WebSocket and SSE endpoints
      # (ADR 0032). A Rack server gives each socket through `rack.hijack`. The thread never
      # runs a hook of the host: the frames of a connection run on the worker pool.
      class Reactor
        # The seconds that one `select` waits. The timers run between two selects.
        TICK = 0.25

        def initialize
          @selector = NIO::Selector.new
          @todo = Queue.new
          @timers = []
          @lock = Mutex.new
          @thread = nil
          @stopping = false
        end

        # Runs the block on the reactor thread. Each change of a monitor goes through here,
        # because a selector is not safe for two threads.
        def run(&block)
          @todo << block
          start
          @selector.wakeup
        end

        # Reads the socket of the connection from now on.
        def attach(connection)
          run do
            monitor = @selector.register(connection.io, :r)
            monitor.value = connection
            connection.monitor = monitor
            # The bytes that the connection wrote before this point wait for the socket.
            monitor.interests = :rw if connection.pending?
          end
        end

        # Tells the reactor that the connection has bytes to write.
        def flush(connection)
          run { open_monitor(connection)&.interests = :rw }
        end

        # Stops the reads and the writes of the connection, and closes its socket.
        def detach(connection)
          run { release(connection) }
        end

        # Calls the block each `seconds`, on the reactor thread.
        def every(seconds, &block)
          @lock.synchronize { @timers << [seconds, now + seconds, block] }
          start
        end

        # Calls the block one time after `seconds`, on the reactor thread.
        def after(seconds, &block)
          @lock.synchronize { @timers << [nil, now + seconds, block] }
          start
        end

        # Stops the thread. The connections close their own sockets first.
        def stop
          thread = @lock.synchronize do
            @stopping = true
            @thread
          end
          return unless thread

          @selector.wakeup
          thread.join(2)
          @selector.close
        end

        private

        def now = Process.clock_gettime(Process::CLOCK_MONOTONIC)

        def start
          @lock.synchronize do
            return if @thread || @stopping

            @thread = Thread.new { work }
            @thread.name = "dovetail-reactor"
          end
        end

        def work
          until @stopping
            drain_todo
            @selector.select(TICK) { |monitor| serve(monitor) }
            run_timers
          end
          drain_todo
        end

        def drain_todo
          loop { guard { @todo.pop(true).call } }
        rescue ThreadError
          nil
        end

        def open_monitor(connection)
          monitor = connection.monitor
          monitor if monitor && !monitor.closed?
        end

        def release(connection)
          @selector.deregister(connection.io) if open_monitor(connection)
          connection.monitor = nil
          close(connection.io)
        end

        def close(io)
          io.close
        rescue IOError, SystemCallError
          nil
        end

        def serve(monitor)
          connection = monitor.value
          guard { connection.readable } if monitor.readable?
          guard { connection.writable } if !monitor.closed? && monitor.writable?
        end

        def run_timers
          due_timers(now).each { |timer| guard { timer[2].call } }
        end

        # The timers that must run at the time `at`. A timer that repeats gets its next time.
        def due_timers(at)
          @lock.synchronize do
            due = @timers.select { |timer| timer[1] <= at }
            @timers -= due.reject(&:first)
            due.select(&:first).each { |timer| timer[1] = at + timer[0] }
            due
          end
        end

        # One bad connection must not stop the thread of each connection.
        def guard
          yield
        rescue ThreadError
          raise
        rescue StandardError => e
          Endpoints.report(e)
        end
      end
    end
  end
end
