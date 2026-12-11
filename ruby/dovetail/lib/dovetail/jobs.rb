# frozen_string_literal: true

require "json"
require "securerandom"

module Dovetail
  # Live job status: a server tells the members of a room how far a long piece of work is. A job
  # is a `job` resource in the store feed, so it needs no new message and works on each
  # transport.
  #
  #   jobs = Dovetail::Jobs::Tracker.new(server)
  #   jobs.run(name: "export", rooms: "user:#{user.id}") do |job|
  #     rows.each_with_index { |row, index| write(row); job.progress(index + 1, rows.size) }
  #     { "url" => url }
  #   end
  module Jobs
    TYPE = "job"
    STATES = %w[queued running succeeded failed cancelled].freeze
    FINISHED = %w[succeeded failed cancelled].freeze

    # The default room of a job: only the status of this job goes there.
    def self.room(id)
      raise ArgumentError, "Dovetail::Jobs.room needs a job id" if id.to_s.empty?

      "job:#{id}"
    end

    # The jobs in the memory of one process. For one process, and for tests. A store has
    # `save(job, rooms, expires_at)`, `load(id)` (gives `[job, rooms]` or nil) and
    # `list(room, now)` (the jobs of a room that are not expired, the oldest first).
    class MemoryStore
      def initialize
        @jobs = {}
        @lock = Mutex.new
      end

      def save(job, rooms, expires_at)
        copy = Marshal.load(Marshal.dump([job, rooms]))
        @lock.synchronize { @jobs[job["id"]] = [*copy, expires_at] }
      end

      def load(id)
        entry = @lock.synchronize { @jobs[id] }
        entry && Marshal.load(Marshal.dump(entry.first(2)))
      end

      def list(room, now)
        @lock.synchronize do
          @jobs.delete_if { |_id, (_job, _rooms, expires_at)| expires_at && expires_at <= now }
          @jobs.values.select { |_job, rooms, _| rooms.include?(room) }.map { |job, _, _| Marshal.load(Marshal.dump(job)) }
        end
      end
    end

    # One job. Each method that changes the job publishes it.
    class Handle
      attr_reader :id

      def initialize(tracker, job, rooms)
        @tracker = tracker
        @job = job
        @rooms = rooms
        @id = job["id"]
        @sent_at = nil
        @lock = Mutex.new
      end

      # The job as it is now.
      def resource = @job

      # The job starts.
      def running(message = nil)
        change(now: true) do |a|
          start(a)
          a["message"] = message unless message.nil?
        end
      end

      # `progress(0.5)`: the part that is done. `progress(5, 20)`: the units that are done.
      def progress(done, total = nil, message = nil)
        queued = attributes["state"] == "queued"
        change(now: queued) do |a|
          start(a)
          if total.nil?
            a["progress"] = clamp(done)
          else
            a["done"] = done
            a["total"] = total
            a["progress"] = clamp(total.positive? ? done.fdiv(total) : 0)
          end
          a["message"] = message unless message.nil?
        end
      end

      # Adds a line to the log.
      def log(line)
        change(now: false) { |a| a["log"] = (a["log"] + [line.to_s]).last(@tracker.log_lines) }
      end

      def succeed(result = nil)
        change(now: true) do |a|
          a["progress"] = 1
          a["done"] = a["total"] unless a["total"].nil?
          a["result"] = json(result)
          finish(a, "succeeded")
        end
      end

      def fail(error)
        change(now: true) do |a|
          # The message only: a backtrace can show paths and data of the server.
          a["error"] = error.is_a?(Exception) ? error.message : error.to_s
          finish(a, "failed")
        end
      end

      def cancel = change(now: true) { |a| finish(a, "cancelled") }

      private

      def attributes = @job["attributes"]

      def change(now:)
        @lock.synchronize do
          next if FINISHED.include?(attributes["state"])

          yield attributes
          # Progress and log lines: at most one publish in each interval. The next change
          # carries the newest state.
          next if !now && @sent_at && @tracker.time - @sent_at < @tracker.throttle

          @sent_at = @tracker.time
          @tracker.publish(@job, @rooms)
        end
      end

      def start(attributes)
        attributes["state"] = "running"
        attributes["startedAt"] ||= @tracker.timestamp
      end

      def finish(attributes, state)
        attributes["state"] = state
        attributes["finishedAt"] = @tracker.timestamp
      end

      def clamp(part)
        part = part.to_f
        part.nan? ? 0 : part.clamp(0, 1).then { |value| value == value.to_i ? value.to_i : value }
      end

      def json(value)
        JSON.parse(JSON.generate(value)) if plain?(value)
      end

      def plain?(value)
        case value
        when nil, true, false, String, Integer then true
        when Float then value.finite?
        when Array then value.all? { |item| plain?(item) }
        when Hash then value.all? { |key, item| key.is_a?(String) && plain?(item) }
        else false
        end
      end
    end

    # Tracks jobs on a Dovetail server.
    class Tracker
      attr_reader :log_lines, :throttle

      # `log_lines`: the log lines that a job keeps. `throttle`: the shortest time in seconds
      # between two publishes of progress or log lines of one job. `keep`: the seconds that a
      # finished job stays for a member that joins later. `store`: with more than one process,
      # a store that the processes share. `otel`: the OpenTelemetry API (default: the
      # `OpenTelemetry` module, when the app loaded it), and `context` its `Context` class.
      def initialize(server, log_lines: 50, throttle: 0.1, keep: 300, store: MemoryStore.new, clock: -> { Time.now },
                     id: -> { SecureRandom.uuid }, otel: :default, context: nil)
        @server = server
        @log_lines = log_lines
        @throttle = throttle
        @keep = keep
        @store = store
        @clock = clock
        @make_id = id
        @otel = otel == :default ? (::OpenTelemetry if defined?(::OpenTelemetry)) : otel
        @context = context || (@otel::Context if @otel.respond_to?(:const_get) && @otel.const_defined?(:Context))
        @known = {}
        @lock = Mutex.new
        @stop = server.snapshot { |room, _user| @store.list(room, time).map { |job| { "data" => job } } }
      end

      # Makes a queued job and publishes it.
      def start(name:, id: nil, rooms: nil, total: nil, message: nil, traceparent: nil, attributes: {})
        id ||= @make_id.call
        rooms = rooms.nil? ? [Jobs.room(id)] : Array(rooms).map(&:to_s)
        job = { "type" => TYPE, "id" => id.to_s, "attributes" => attributes.transform_keys(&:to_s).merge(
          "name" => name.to_s, "state" => "queued", "progress" => total && 0, "done" => total && 0,
          "total" => total, "message" => message, "log" => [], "queuedAt" => timestamp, "startedAt" => nil,
          "finishedAt" => nil, "error" => nil, "result" => nil, "traceparent" => traceparent || active_trace
        ) }
        @lock.synchronize { @known[job["id"]] = job }
        publish(job, rooms)
        Handle.new(self, job, rooms)
      end

      # Runs a block as a job: running, then succeeded with its result, or failed.
      def run(**init, &work)
        job = start(**init)
        return perform(job, &work) unless @otel

        attributes = job.resource["attributes"]
        span_attributes = { "dovetail.job.id" => job.id, "dovetail.job.name" => attributes["name"] }
        in_trace(attributes["traceparent"]) do
          @otel.tracer_provider.tracer("dovetail").in_span("job #{attributes['name']}", attributes: span_attributes) do |span|
            perform(job, &work)
          ensure
            span.set_attribute("dovetail.job.state", attributes["state"])
          end
        end
      end

      # The handle of a job in the store, as one that another process made.
      def attach(id)
        job, rooms = @store.load(id.to_s)
        return nil unless job

        @lock.synchronize { @known[job["id"]] = job }
        Handle.new(self, job, rooms)
      end

      # A job that this tracker made or attached.
      def get(id) = @lock.synchronize { @known[id.to_s] }

      # Removes the snapshot provider.
      def stop = @stop.call

      # For the handles.
      def time = @clock.call
      def timestamp = time.utc.strftime("%Y-%m-%dT%H:%M:%S.%LZ")

      def publish(job, rooms)
        expires_at = FINISHED.include?(job["attributes"]["state"]) ? time + @keep : nil
        @store.save(job, rooms, expires_at)
        # A copy, because the feed log of the server keeps the document.
        rooms.each { |room| @server.publish(room, { "data" => Marshal.load(Marshal.dump(job)) }) }
      end

      private

      def perform(job)
        job.running
        result = yield job
        job.succeed(result)
        result
      rescue StandardError => e
        job.fail(e)
        raise
      end

      def active_trace
        return nil unless @otel

        carrier = {}
        @otel.propagation.inject(carrier)
        carrier["traceparent"]
      end

      def in_trace(traceparent, &)
        return yield unless traceparent && @context

        @context.with_current(@otel.propagation.extract({ "traceparent" => traceparent }), &)
      end
    end
  end
end
