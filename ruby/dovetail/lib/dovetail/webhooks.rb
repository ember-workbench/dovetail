# frozen_string_literal: true

require "net/http"
require "time"
require "uri"
require_relative "resource"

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

      def copy(delivery) = Resource.copy(delivery)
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
  end
end

require_relative "webhooks/signature"
require_relative "webhooks/sender"
require_relative "webhooks/hub"
require_relative "webhooks/app"
