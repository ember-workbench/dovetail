# frozen_string_literal: true

require "json"
require "openssl"

module Dovetail
  module Webhooks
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
  end
end
