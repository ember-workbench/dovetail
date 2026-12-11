# frozen_string_literal: true

require "json"
require "net/http"
require "openssl"
require "securerandom"
require "time"
require "uri"

module Dovetail
  # Webhook inbox and outbox. The inbox takes the webhooks of other services: it checks the
  # signature, takes each webhook only once, and gives it to the handler of the app. The outbox
  # sends the webhooks of the app: it signs each request, and tries again after a failure. Each
  # delivery is a `webhook-delivery` resource in the store feed, so the members of a room see
  # each one live, on each transport.
  #
  #   hooks = Dovetail::Webhooks::Hub.new(server)
  #   hooks.source("stripe", verify: Dovetail::Webhooks::Signature.stripe(secret)) { |webhook| bill(webhook) }
  #   hooks.endpoint("crm", url: "https://crm.example.com/hooks", secret: secret)
  #   hooks.deliver("crm", event: "invoice.paid", payload: { id: invoice.id })
  module Webhooks
    TYPE = "webhook-delivery"
    ROOM = "webhooks"
    STATES = %w[pending retrying delivered failed].freeze
    FINISHED = %w[delivered failed].freeze
    ACTIONS = %w[retry].freeze
    TRACEPARENT = /\A\h{2}-\h{32}-\h{16}-\h{2}\z/

    # The default rule of the outbox: a public `https` URL with a host name. An IP address,
    # `localhost` and a local name are refused, so a URL of a customer cannot reach your network.
    def self.public_https?(uri)
      return false unless uri.is_a?(URI::HTTPS)

      host = uri.host.to_s.downcase
      return false if host.start_with?("[") || host.match?(/\A[\d.]+\z/) || !host.include?(".")

      !host.match?(/(\A|\.)(localhost|local|internal|lan|home|intranet)\z/)
    end

    # A URL for a person to read: no query, no fragment, no user and no password.
    def self.url_label(url)
      uri = URI.parse(url.to_s)
      return nil unless uri.is_a?(URI::HTTP) && uri.host

      port = uri.port == uri.default_port ? "" : ":#{uri.port}"
      "#{uri.scheme}://#{uri.host}#{port}#{uri.path.empty? ? '/' : uri.path}"
    rescue URI::InvalidURIError
      nil
    end

    # The signatures of webhooks. The outbox signs each request as the Standard Webhooks
    # specification says (https://www.standardwebhooks.com). A verifier is a proc that gets the
    # headers (a hash with names in lower case), the body as it came and the time, and gives
    # `{ id:, event: }`, or nil to refuse the request.
    module Signature
      module_function

      # The value of the `webhook-signature` header: `v1,<Base64 of HMAC-SHA256 of
      # "id.timestamp.body">`. `timestamp` is in seconds. A secret is `whsec_<Base64>`, or text.
      def sign(secret:, id:, timestamp:, body:)
        "v1,#{[OpenSSL::HMAC.digest('SHA256', key(secret), "#{id}.#{timestamp}.#{body}")].pack('m0')}"
      end

      # The verifier for a sender that follows Standard Webhooks, as the outbox of Dovetail does.
      # `tolerance`: the most seconds between the time of the signature and now.
      def standard(secret, tolerance: 300)
        lambda do |headers, body, now|
          id, timestamp, given = headers.values_at("webhook-id", "webhook-timestamp", "webhook-signature")
          next nil unless id && given && in_time?(timestamp, now, tolerance)

          expected = sign(secret: secret, id: id, timestamp: timestamp.to_i, body: body)
          # The header can have more than one signature, while the sender changes its secret.
          next nil unless given.split.any? { |one| same?(one, expected) }

          { id: id, event: fields(body)["type"] }
        end
      end

      # The verifier for GitHub: `X-Hub-Signature-256`, `X-GitHub-Delivery` and `X-GitHub-Event`.
      def github(secret)
        lambda do |headers, body, _now|
          given, id = headers.values_at("x-hub-signature-256", "x-github-delivery")
          next nil unless given && id
          next nil unless same?(given, "sha256=#{OpenSSL::HMAC.hexdigest('SHA256', secret, body)}")

          { id: id, event: headers["x-github-event"] }
        end
      end

      # The verifier for Stripe: `Stripe-Signature`, and the `id` and the `type` of the event.
      def stripe(secret, tolerance: 300)
        lambda do |headers, body, now|
          parts = headers["stripe-signature"].to_s.split(",").map { |part| part.split("=", 2) }
          timestamp = parts.assoc("t")&.last
          given = parts.select { |name, _| name == "v1" }.map { |_, value| value.to_s }
          next nil if given.empty? || !in_time?(timestamp, now, tolerance)

          expected = OpenSSL::HMAC.hexdigest("SHA256", secret, "#{timestamp}.#{body}")
          next nil unless given.any? { |one| same?(one, expected) }

          event = fields(body)
          event["id"] && { id: event["id"], event: event["type"] }
        end
      end

      # The key bytes of a secret: the Base64 part after `whsec_`, or the text itself.
      def key(secret)
        secret.start_with?("whsec_") ? secret.delete_prefix("whsec_").unpack1("m0") : secret
      rescue ArgumentError
        secret
      end

      def in_time?(timestamp, now, tolerance)
        timestamp.to_s.match?(/\A\d+\z/) && (now.to_i - timestamp.to_i).abs <= tolerance
      end

      # Compares two texts in a time that does not show where they differ.
      def same?(left, right)
        left.bytesize == right.bytesize && OpenSSL.fixed_length_secure_compare(left, right)
      end

      # The `id` and the `type` of a JSON body, when it has them as text.
      def fields(body)
        parsed = JSON.parse(body)
        parsed.is_a?(Hash) ? parsed.slice("id", "type").select { |_, value| value.is_a?(String) } : {}
      rescue JSON::ParserError
        {}
      end
    end

    # The deliveries in the memory of one process. For one process, and for tests.
    #
    # A store has `create(delivery, rooms, body)` (false, and nothing kept, when a delivery with
    # the id is there: the inbox uses that to take a webhook only once, so it must be atomic),
    # `save(delivery, rooms, body, expires_at)`, `load(id)` (gives `[delivery, rooms, body]` or
    # nil), `list(room, now, limit)` (the newest deliveries of a room that are not expired, the
    # oldest first) and `due(now)` (the ids of the outbox deliveries that wait for an attempt).
    class MemoryStore
      def initialize
        @entries = {}
        @lock = Mutex.new
      end

      def create(delivery, rooms, body)
        @lock.synchronize do
          next false if @entries.key?(delivery["id"])

          @entries[delivery["id"]] = [copy(delivery), rooms.dup, body, nil]
          true
        end
      end

      def save(delivery, rooms, body, expires_at)
        @lock.synchronize { @entries[delivery["id"]] = [copy(delivery), rooms.dup, body, expires_at] }
      end

      def load(id)
        entry = @lock.synchronize { @entries[id] }
        entry && [copy(entry[0]), entry[1].dup, entry[2]]
      end

      def list(room, now, limit)
        @lock.synchronize do
          @entries.delete_if { |_id, entry| entry[3] && entry[3] <= now }
          @entries.values.select { |entry| entry[1].include?(room) }.last(limit).map { |entry| copy(entry[0]) }
        end
      end

      def due(now)
        @lock.synchronize do
          @entries.values.map(&:first).select { |delivery| Webhooks.due?(delivery, now) }.map { |d| d["id"] }
        end
      end

      private

      def copy(delivery) = Marshal.load(Marshal.dump(delivery))
    end

    # True for an outbox delivery that waits for an attempt at `now` or before.
    def self.due?(delivery, now)
      a = delivery["attributes"]
      return false if a["direction"] != "out" || FINISHED.include?(a["state"])

      a["nextAttemptAt"].nil? || Time.iso8601(a["nextAttemptAt"]) <= now
    end

    # Sends one request with Net::HTTP. Gives the HTTP status. It does not follow a redirect.
    NET_HTTP = lambda do |url, headers, body, timeout|
      uri = URI.parse(url)
      http = Net::HTTP.new(uri.host, uri.port)
      http.use_ssl = uri.scheme == "https"
      http.open_timeout = http.read_timeout = http.write_timeout = timeout
      http.max_retries = 0
      http.post(uri.request_uri, body, headers).code.to_i
    end

    # Runs each attempt in a thread of this process. An app with a job queue gives its own
    # scheduler, as the Rails gem does, so an attempt is not lost when the process stops.
    class ThreadScheduler
      def initialize(hub, clock)
        @hub = hub
        @clock = clock
      end

      def call(id, at)
        Thread.new do
          wait = at - @clock.call
          sleep(wait) if wait.positive?
          @hub.attempt(id)
        end
      end
    end

    # The webhook inbox and outbox of a Dovetail server.
    class Hub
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
      def initialize(server, store: MemoryStore.new, rooms: ROOM, clock: -> { Time.now },
                     id: -> { SecureRandom.uuid }, http: NET_HTTP, backoff: [5, 30, 300, 1800, 7200], timeout: 10,
                     keep: 7 * 86_400, limit: 100, can_manage: nil, allow_url: nil, endpoints: nil, scheduler: nil,
                     otel: :default, context: nil)
        @server = server
        @store = store
        @rooms = Array(rooms).map(&:to_s)
        @clock = clock
        @make_id = id
        @http = http
        @backoff = backoff
        @timeout = timeout
        @keep = keep
        @can_manage = can_manage
        @allow_url = allow_url || Webhooks.method(:public_https?)
        @resolve = endpoints
        @scheduler = scheduler || ThreadScheduler.new(self, clock)
        @otel = otel == :default ? (::OpenTelemetry if defined?(::OpenTelemetry)) : otel
        @context = context || (@otel::Context if @otel.respond_to?(:const_get) && @otel.const_defined?(:Context))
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
        delivery = resource(id, "in", name.to_s, verified[:event], nil, 1,
                            given.to_s.match?(TRACEPARENT) ? given : active_trace)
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
        delivery = resource(id, "out", endpoint.to_s, event.to_s, known && Webhooks.url_label(known[:url]),
                            @backoff.size + 1, traceparent || active_trace)
        body = JSON.generate("type" => event.to_s, "timestamp" => timestamp, "data" => payload)
        rooms = rooms.nil? ? @rooms : Array(rooms).map(&:to_s)
        unless @store.create(delivery, rooms, body)
          raise ArgumentError, "dovetail: there is a webhook delivery with the id #{id}"
        end

        announce(delivery, rooms)
        @scheduler.call(id, time)
        delivery
      end

      # One attempt of an outbox delivery: the scheduler calls it. An attempt of a finished
      # delivery, or one that comes before its time, does nothing.
      def attempt(id, manual: false)
        @locks[id.to_s].synchronize do
          delivery, rooms, body = @store.load(id.to_s)
          next unless delivery && delivery["attributes"]["direction"] == "out"

          a = delivery["attributes"]
          next if !manual && !Webhooks.due?(delivery, time)

          a["attempts"] += 1
          started = time
          in_span("webhook send #{a['peer']}", delivery) do |traced|
            a["status"], a["error"] = post(delivery, body, traced)
            finish_attempt(delivery, rooms, body, started)
          end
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
      def iso(at) = at.utc.strftime("%Y-%m-%dT%H:%M:%S.%LZ")
      def timestamp = iso(time)
      def refuse(status) = [status, { "errors" => [{ "status" => status.to_s, "title" => WebhooksApp::TITLES[status] }] }]

      def resource(id, direction, peer, event, url, max_attempts, traceparent)
        { "type" => TYPE, "id" => id,
          "attributes" => {
            "direction" => direction, "state" => "pending", "event" => event, "peer" => peer, "url" => url,
            "attempts" => 0, "maxAttempts" => max_attempts, "status" => nil, "error" => nil,
            "createdAt" => timestamp, "nextAttemptAt" => nil, "finishedAt" => nil, "durationMs" => nil,
            "traceparent" => traceparent
          } }
      end

      def endpoint_of(name)
        found = @endpoints[name] || @resolve&.call(name)
        found&.transform_keys(&:to_sym)
      end

      # A copy for each room, because the feed log of the server keeps the document.
      def announce(delivery, rooms)
        rooms.each { |room| @server.publish(room, { "data" => Marshal.load(Marshal.dump(delivery)) }) }
      end

      def publish(delivery, rooms, body)
        finished = FINISHED.include?(delivery["attributes"]["state"])
        @store.save(delivery, rooms, body, finished ? time + @keep : nil)
        announce(delivery, rooms)
      end

      # One request of the outbox. Gives the HTTP status and the message of the error.
      def post(delivery, body, traced)
        endpoint = endpoint_of(delivery["attributes"]["peer"])
        return [nil, "There is no endpoint with this name"] unless endpoint

        uri = begin
          URI.parse(endpoint[:url].to_s)
        rescue URI::InvalidURIError
          nil
        end
        return [nil, "The URL of the endpoint is not valid"] unless uri.is_a?(URI::HTTP)
        return [nil, "The URL is not allowed"] unless @allow_url.call(uri)

        seconds = time.to_i
        headers = {
          "content-type" => "application/json", "webhook-id" => delivery["id"], "webhook-timestamp" => seconds.to_s,
          "webhook-signature" => Signature.sign(secret: endpoint[:secret], id: delivery["id"], timestamp: seconds,
                                                body: body)
        }
        # In a span, the receiver continues the trace of this attempt.
        trace = traced ? active_trace : delivery["attributes"]["traceparent"]
        headers["traceparent"] = trace if trace
        status = @http.call(endpoint[:url].to_s, headers, body, @timeout).to_i
        [status, (200..299).cover?(status) ? nil : "HTTP #{status}"]
      rescue Timeout::Error
        [nil, "No answer in #{@timeout} seconds"]
      rescue StandardError => e
        # The message only: a backtrace can show paths and data of the server.
        [nil, e.message]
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
        a["nextAttemptAt"] = a["state"] == "retrying" ? iso(now + wait) : nil
        a["finishedAt"] = FINISHED.include?(a["state"]) ? iso(now) : nil
        publish(delivery, rooms, body)
        @scheduler.call(delivery["id"], now + wait) if a["state"] == "retrying"
      end

      # Runs the handler of the app for an inbox delivery.
      def handle(id)
        @locks[id].synchronize do
          delivery, rooms, body = @store.load(id)
          next unless delivery && delivery["attributes"]["direction"] == "in"

          a = delivery["attributes"]
          next if a["state"] == "delivered"

          a["attempts"] += 1
          started = time
          in_span("webhook receive #{a['peer']}", delivery) do
            a["state"], a["error"] = run_handler(delivery, body, id.delete_prefix("#{a['peer']}:"))
            a["durationMs"] = ((time - started) * 1000).round
            a["finishedAt"] = timestamp
            publish(delivery, rooms, body)
          end
        end
      end

      def run_handler(delivery, body, external_id)
        _verify, handler = @sources[delivery["attributes"]["peer"]]
        raise "There is no source with this name" unless handler

        payload = begin
          JSON.parse(body)
        rescue JSON::ParserError
          nil
        end
        handler.call({ id: external_id, event: delivery["attributes"]["event"], body: body, payload: payload,
                       delivery: Marshal.load(Marshal.dump(delivery)) })
        ["delivered", nil]
      rescue StandardError => e
        ["failed", e.message]
      end

      def active_trace
        return nil unless @otel

        carrier = {}
        @otel.propagation.inject(carrier)
        carrier["traceparent"]
      end

      # Runs the block in a span that continues the trace of the delivery. The span has ids and
      # names only, and never the body of a webhook. With no API, it only runs the block.
      def in_span(name, delivery)
        return yield(false) unless @otel

        a = delivery["attributes"]
        attributes = { "dovetail.webhook.id" => delivery["id"], "dovetail.webhook.direction" => a["direction"],
                       "dovetail.webhook.peer" => a["peer"], "dovetail.webhook.attempt" => a["attempts"] }
        attributes["dovetail.webhook.event"] = a["event"] if a["event"]
        traced = lambda do
          @otel.tracer_provider.tracer("dovetail").in_span(name, attributes: attributes) do |span|
            yield(true)
          ensure
            span.set_attribute("dovetail.webhook.state", a["state"])
            span.set_attribute("http.response.status_code", a["status"]) if a["status"]
            mark_error(span, a["error"]) if a["error"]
          end
        end
        return traced.call unless a["traceparent"] && @context

        @context.with_current(@otel.propagation.extract({ "traceparent" => a["traceparent"] }), &traced)
      end

      # Sets the error status of a span, with the real OpenTelemetry API.
      def mark_error(span, message)
        return unless @otel.respond_to?(:const_defined?) && @otel.const_defined?(:Trace)

        span.status = @otel::Trace::Status.error(message)
      end
    end
  end

  # The HTTP endpoints of the webhooks as a Rack app, as the Node server has them:
  #
  #   POST /<source>   a webhook of a source of the inbox, with the signature of the sender
  #   POST /           { "action": "retry", "id": ... }
  #
  # For `POST /`, the user comes from the `Authorization: Bearer <token>` header and the
  # `authenticate` hook, and the `can_manage` rule must let the user ask.
  class WebhooksApp
    JSON_API = { "content-type" => "application/vnd.api+json" }.freeze
    MAX_REQUEST = 4096
    TITLES = { 400 => "Bad request", 401 => "Unauthorized", 403 => "Forbidden", 404 => "Not found",
               405 => "Method not allowed", 413 => "Content too large" }.freeze

    # `hub` is a Dovetail::Webhooks::Hub, or a proc that gives it. `max_body`: the most bytes of
    # the body of an inbox webhook.
    def initialize(hub, max_body: 1_048_576)
      @hub = hub
      @max_body = max_body
    end

    def call(env)
      path = env["PATH_INFO"].to_s.delete_prefix("/").delete_suffix("/")
      return refuse(404) if path.include?("/")
      return refuse(405) unless env["REQUEST_METHOD"] == "POST"

      hub = @hub.respond_to?(:call) ? @hub.call : @hub
      path.empty? ? manage(hub, env) : receive(hub, path, env)
    end

    private

    def receive(hub, name, env)
      body = env["rack.input"]&.read(@max_body + 1).to_s
      return refuse(413) if body.bytesize > @max_body

      body = body.force_encoding(Encoding::UTF_8)
      return refuse(400) unless body.valid_encoding?

      answer(*hub.receive(name, headers: headers_of(env), body: body))
    end

    # The HTTP headers of a Rack request, with the names as the sender wrote them in lower case.
    def headers_of(env)
      env.each_with_object({}) do |(key, value), headers|
        headers[key.delete_prefix("HTTP_").downcase.tr("_", "-")] = value if key.start_with?("HTTP_")
      end
    end

    def manage(hub, env)
      header = env["HTTP_AUTHORIZATION"].to_s
      user = hub.server.authenticate(header.start_with?("Bearer ") ? header.delete_prefix("Bearer ") : nil)
      return refuse(401) unless user

      text = env["rack.input"]&.read(MAX_REQUEST + 1).to_s
      return refuse(413) if text.bytesize > MAX_REQUEST

      id = request(text)
      return refuse(400) unless id

      delivery = hub.get(id)
      return refuse(404) unless delivery
      return refuse(403) unless hub.can_manage?(user, delivery)

      answer(200, { "data" => hub.retry(id) || delivery })
    end

    # The id of a body, or nil when the body is not valid.
    def request(text)
      body = JSON.parse(text)
      return nil unless body.is_a?(Hash) && Webhooks::ACTIONS.include?(body["action"])

      body["id"] if body["id"].is_a?(String) && !body["id"].empty?
    rescue JSON::ParserError
      nil
    end

    def answer(status, body) = [status, JSON_API.dup, [JSON.generate(body)]]
    def refuse(status) = answer(status, { "errors" => [{ "status" => status.to_s, "title" => TITLES[status] }] })
  end
end
