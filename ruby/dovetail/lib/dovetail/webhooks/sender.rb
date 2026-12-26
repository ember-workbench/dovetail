# frozen_string_literal: true

require "time"
require "uri"

module Dovetail
  module Webhooks
    # Sends the requests of the outbox. It signs each request, and it refuses a URL that is not
    # allowed.
    #
    # @api private
    class Sender
      # `endpoints`: a proc that gives `{ url:, secret: }` for a name, or nil. The other options
      # are the ones of the hub.
      def initialize(endpoints:, http:, allow_url:, timeout:, clock:)
        @endpoints = endpoints
        @http = http
        @allow_url = allow_url
        @timeout = timeout
        @clock = clock
      end

      # One request. Gives the HTTP status and the message of the error. The block gives the
      # `traceparent` of the request, or nil.
      def call(delivery, body)
        endpoint = @endpoints.call(delivery["attributes"]["peer"])
        return [nil, "There is no endpoint with this name"] unless endpoint

        url = endpoint[:url].to_s
        refusal = refusal_of(url)
        return [nil, refusal] if refusal

        headers = sign(delivery["id"], body, endpoint[:secret])
        trace = yield
        headers["traceparent"] = trace if trace
        status = @http.call(url, headers, body, @timeout).to_i
        [status, (200..299).cover?(status) ? nil : "HTTP #{status}"]
      rescue Timeout::Error
        [nil, "No answer in #{@timeout} seconds"]
      rescue StandardError => e
        # The message only: a backtrace can show paths and data of the server.
        [nil, e.message]
      end

      private

      # The reason not to send to the URL, or nil.
      def refusal_of(url)
        uri = parse(url)
        return "The URL of the endpoint is not valid" unless uri.is_a?(URI::HTTP)

        "The URL is not allowed" unless @allow_url.call(uri)
      end

      def parse(url)
        URI.parse(url)
      rescue URI::InvalidURIError
        nil
      end

      def sign(id, body, secret)
        seconds = @clock.call.to_i
        { "content-type" => "application/json", "webhook-id" => id, "webhook-timestamp" => seconds.to_s,
          "webhook-signature" => Signature.sign(secret: secret, id: id, timestamp: seconds, body: body) }
      end
    end
  end
end
