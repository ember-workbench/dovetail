# frozen_string_literal: true

require "json"
require "securerandom"
require "time"
require_relative "sender"
require_relative "../endpoint"
require_relative "../resource"
require_relative "../telemetry"

module Dovetail
  module Webhooks
    # The webhook inbox and outbox of a Dovetail server.
    class Hub
      # The attributes of a new delivery.
      NEW = { "direction" => nil, "state" => "pending", "event" => nil, "peer" => nil, "url" => nil,
              "attempts" => 0, "maxAttempts" => 1, "status" => nil, "error" => nil, "createdAt" => nil,
              "nextAttemptAt" => nil, "finishedAt" => nil, "durationMs" => nil, "traceparent" => nil }.freeze
      private_constant :NEW

      attr_reader :server

      # `rooms`: the rooms that get each delivery. `backoff`: the wait in seconds before each new
      # attempt; a delivery has one more attempt than this list has waits. `timeout`: the most
      # seconds of one attempt. `keep`: the seconds that a finished delivery stays for a member
      # that joins later. `limit`: the most deliveries that a member that joins a room gets.
      # `can_manage`: a proc that gets `(user, delivery)` and says if the user can ask for one
      # more attempt (default: no user can). `allow_url`: a proc that gets a URI and says if the
      # outbox can send to it (default: `Webhooks.public_https?`). `endpoints`: a proc that gives
      # `{ url:, secret: }` for a name that `endpoint` did not add. `scheduler`: a proc that gets
      # `(id, time)` and calls `attempt(id)` at that time (default: a thread). `http`: a proc
      # that gets `(url, headers, body, timeout)` and gives the HTTP status. `otel`: the
      # OpenTelemetry API (default: the `OpenTelemetry` module, when the app loaded it), and
      # `context` its `Context` class.
      # skillsaw-exempt CQ-PARAM: Public API. Each parameter is a keyword option.
      def initialize(server, store: MemoryStore.new, rooms: ROOM, clock: -> { Time.now },
                     id: -> { SecureRandom.uuid }, http: NET_HTTP, backoff: [5, 30, 300, 1800, 7200], timeout: 10,
                     keep: 7 * 86_400, limit: 100, can_manage: nil, allow_url: nil, endpoints: nil, scheduler: nil,
                     otel: :default, context: nil)
        @server = server
        @store = store
        @rooms = Array(rooms).map(&:to_s)
        @clock = clock
        @make_id = id
        @backoff = backoff
        @keep = keep
        @can_manage = can_manage
        @resolve = endpoints
        @sender = Sender.new(endpoints: method(:endpoint_of), http: http, timeout: timeout, clock: clock,
                             allow_url: allow_url || Webhooks.method(:public_https?))
        @scheduler = scheduler || ThreadScheduler.new(self, clock)
        @telemetry = Telemetry.new(otel, context: context)
        @sources = {}
        @endpoints = {}
        @locks = Hash.new { |hash, key| hash[key] = Mutex.new }
        @lock = Mutex.new
        @stop = server.snapshot { |room, _user| @store.list(room, time, limit).map { |d| { "data" => d } } }
      end

      # Adds a service that sends webhooks to the app. `verify`: `Signature.standard(secret)`,
      # `Signature.github(secret)`, `Signature.stripe(secret)` or your proc. The block is the
      # work of the app for one webhook: it gets `{ id:, event:, body:, payload:, delivery: }`.
      # The delivery fails when the block raises.
      def source(name, verify:, &handle)
        raise ArgumentError, "dovetail: a source name has no colon" if name.to_s.empty? || name.to_s.include?(":")

        @sources[name.to_s] = [verify, handle]
      end

      # Adds a place where the outbox sends. The receiver has the same secret.
      def endpoint(name, url:, secret:)
        @endpoints[name.to_s] = { url: url, secret: secret }
      end

      # The inbox: one request of a source. Gives the status and the JSON body. It answers 200
      # when the webhook is kept, also when the handler fails, so the sender does not send it
      # again. It answers 401 for a bad signature.
      def receive(name, headers:, body:)
        verify, = @sources[name.to_s]
        return refuse(404) unless verify

        headers = headers.to_h { |key, value| [key.to_s.downcase, value] }
        verified = verify.call(headers, body, time)
        return refuse(401) unless verified

        id = "#{name}:#{verified[:id]}"
        given = headers["traceparent"]
        delivery = resource(id, "direction" => "in", "peer" => name.to_s, "event" => verified[:event],
                                "traceparent" => given.to_s.match?(TRACEPARENT) ? given : @telemetry.traceparent)
        # A sender sends a webhook again when it gets no answer in time. The second one does no work.
        return [200, { "meta" => { "duplicate" => true } }] unless @store.create(delivery, @rooms, body)

        announce(delivery, @rooms)
        handle(id)
        [200, { "meta" => { "duplicate" => false } }]
      end

      # The outbox: keeps a delivery, publishes it, and asks the scheduler for the first attempt.
      # The receiver gets `{ "type", "timestamp", "data" }`. It does not wait for the attempt.
      def deliver(endpoint, event:, payload:, id: nil, rooms: nil, traceparent: nil)
        id = (id || @make_id.call).to_s
        known = endpoint_of(endpoint.to_s)
        delivery = resource(id, "direction" => "out", "peer" => endpoint.to_s, "event" => event.to_s,
                                "url" => known && Webhooks.url_label(known[:url]), "maxAttempts" => @backoff.size + 1,
                                "traceparent" => traceparent || @telemetry.traceparent)
        body = JSON.generate("type" => event.to_s, "timestamp" => timestamp, "data" => payload)
        rooms = rooms.nil? ? @rooms : Array(rooms).map(&:to_s)
        created = @store.create(delivery, rooms, body)
        raise ArgumentError, "dovetail: there is a webhook delivery with the id #{id}" unless created

        announce(delivery, rooms)
        @scheduler.call(id, time)
        delivery
      end

      # One attempt of an outbox delivery: the scheduler calls it. An attempt of a finished
      # delivery, or one that comes before its time, does nothing.
      def attempt(id, manual: false)
        exclusive(id.to_s, "out") do |delivery, rooms, body|
          send_out(delivery, rooms, body) if manual || Webhooks.due?(delivery, time)
        end
        nil
      end

      # One more attempt of a delivery now: the outbox sends it again, and the inbox runs the
      # handler again when it failed. Nil when there is no such delivery.
      def retry(id)
        delivery, = @store.load(id.to_s)
        return nil unless delivery

        delivery["attributes"]["direction"] == "out" ? attempt(id, manual: true) : handle(id.to_s)
        get(id)
      end

      def get(id) = @store.load(id.to_s)&.first

      # Asks the scheduler for the attempts that are due in the store. Call it when the process
      # starts, and from a schedule when attempts can be lost. Gives the number of deliveries.
      def resume
        ids = @store.due(time)
        ids.each { |id| @scheduler.call(id, time) }
        ids.size
      end

      # True when `user` can ask for one more attempt of the delivery.
      def can_manage?(user, delivery) = !@can_manage.nil? && @can_manage.call(user, delivery) == true

      # Removes the snapshot provider.
      def stop = @stop.call

      private

      def time = @clock.call
      def timestamp = Resource.iso(time)
      def refuse(status) = [status, { "errors" => [{ "status" => status.to_s, "title" => Endpoint::TITLES[status] }] }]

      def resource(id, attributes)
        { "type" => TYPE, "id" => id, "attributes" => NEW.merge(attributes, "createdAt" => timestamp) }
      end

      def endpoint_of(name)
        found = @endpoints[name] || @resolve&.call(name)
        found&.transform_keys(&:to_sym)
      end

      def announce(delivery, rooms) = Resource.publish(@server, rooms, delivery)

      # Gives a stored delivery of the direction to the block, one block at a time for each id.
      def exclusive(id, direction)
        @lock.synchronize { @locks[id] }.synchronize do
          delivery, rooms, body = @store.load(id)
          yield delivery, rooms, body if delivery && delivery["attributes"]["direction"] == direction
        end
      end

      def publish(delivery, rooms, body)
        finished = FINISHED.include?(delivery["attributes"]["state"])
        @store.save(delivery, rooms, body, finished ? time + @keep : nil)
        announce(delivery, rooms)
      end

      # Runs one attempt of an outbox delivery.
      def send_out(delivery, rooms, body)
        a = delivery["attributes"]
        a["attempts"] += 1
        started = time
        in_span("webhook send #{a['peer']}", delivery) do |traced|
          # In a span, the receiver continues the trace of this attempt.
          a["status"], a["error"] = @sender.call(delivery, body) { traced ? @telemetry.traceparent : a["traceparent"] }
          finish_attempt(delivery, rooms, body, started)
        end
      end

      def finish_attempt(delivery, rooms, body, started)
        a = delivery["attributes"]
        now = time
        wait = @backoff[a["attempts"] - 1]
        a["durationMs"] = ((now - started) * 1000).round
        a["state"] = if a["error"].nil? then "delivered"
                     elsif wait then "retrying"
                     else "failed"
                     end
        a["nextAttemptAt"] = a["state"] == "retrying" ? Resource.iso(now + wait) : nil
        a["finishedAt"] = FINISHED.include?(a["state"]) ? Resource.iso(now) : nil
        publish(delivery, rooms, body)
        @scheduler.call(delivery["id"], now + wait) if a["state"] == "retrying"
      end

      # Runs the handler of the app for an inbox delivery.
      def handle(id)
        exclusive(id, "in") do |delivery, rooms, body|
          take_in(delivery, rooms, body) unless delivery["attributes"]["state"] == "delivered"
        end
      end

      def take_in(delivery, rooms, body)
        a = delivery["attributes"]
        a["attempts"] += 1
        started = time
        in_span("webhook receive #{a['peer']}", delivery) do
          a["state"], a["error"] = run_handler(delivery, body, delivery["id"].delete_prefix("#{a['peer']}:"))
          a["durationMs"] = ((time - started) * 1000).round
          a["finishedAt"] = timestamp
          publish(delivery, rooms, body)
        end
      end

      def run_handler(delivery, body, external_id)
        _verify, handler = @sources[delivery["attributes"]["peer"]]
        raise "There is no source with this name" unless handler

        handler.call({ id: external_id, event: delivery["attributes"]["event"], body: body, payload: payload_of(body),
                       delivery: Resource.copy(delivery) })
        ["delivered", nil]
      rescue StandardError => e
        ["failed", e.message]
      end

      def payload_of(body)
        JSON.parse(body)
      rescue JSON::ParserError
        nil
      end

      # Runs the block in a span that continues the trace of the delivery. The span has ids and
      # names only, and never the body of a webhook. The block gets true when there is a span.
      def in_span(name, delivery)
        a = delivery["attributes"]
        @telemetry.continue(a["traceparent"]) do
          @telemetry.span(name, span_attributes(delivery)) do |span|
            yield !span.nil?
          ensure
            describe(span, a) if span
          end
        end
      end

      def span_attributes(delivery)
        a = delivery["attributes"]
        { "dovetail.webhook.id" => delivery["id"], "dovetail.webhook.direction" => a["direction"],
          "dovetail.webhook.peer" => a["peer"], "dovetail.webhook.attempt" => a["attempts"],
          "dovetail.webhook.event" => a["event"] }.compact
      end

      def describe(span, attributes)
        span.set_attribute("dovetail.webhook.state", attributes["state"])
        span.set_attribute("http.response.status_code", attributes["status"]) if attributes["status"]
        @telemetry.mark_error(span, attributes["error"]) if attributes["error"]
      end
    end
  end
end
