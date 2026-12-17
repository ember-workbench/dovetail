# frozen_string_literal: true

require "securerandom"

module Dovetail
  module Rails
    module Endpoints
      # One event stream of `GET /sse`: the wire of `@dovetail-ts/transport-sse`, as on the Node
      # server (ADR 0012, ADR 0024). The first event is `open` with the connection id. Each
      # server frame is one `message` event. Each client frame arrives in a `POST /sse`.
      class SseConnection < Connection
        # The id of the stream. It is a secret: a POST names its stream with it.
        attr_reader :id
        # The SHA-256 of the `Authorization` header of the stream. Each POST must have the same.
        attr_reader :auth

        def initialize(hub, io, auth)
          super(hub, io)
          @id = SecureRandom.uuid
          @auth = auth
        end

        def start
          super
          write("event: open\ndata: #{JSON.generate('connection' => @id)}\n\n")
        end

        # The sink of the session. A frame is one line of JSON, so it is one `data` line.
        def send_text(text)
          write("data: #{text}\n\n") unless ended?
        end

        # The sink of the session. An event stream has no close frame: the stream ends.
        def close(code, reason) = finish(code, reason)

        # A comment line keeps an idle stream open through proxies.
        def heartbeat
          write(": ping\n\n") unless ended?
        end

        private

        # A client sends nothing on the stream. The reactor reads it only to see the end.
        def received(_data) = nil
      end
    end
  end
end
