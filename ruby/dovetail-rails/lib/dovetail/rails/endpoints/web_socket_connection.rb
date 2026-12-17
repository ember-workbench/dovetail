# frozen_string_literal: true

require "websocket/driver"

module Dovetail
  module Rails
    module Endpoints
      # One WebSocket connection of `GET /ws`: the wire of `@dovetail-ts/transport-ws`. Each
      # text frame is one protocol frame, both ways, as on the Node server (ADR 0012).
      class WebSocketConnection < Connection
        # The Rack env and the URL: `WebSocket::Driver.rack` reads them.
        attr_reader :env, :url

        def initialize(hub, io, env)
          super(hub, io)
          @env = env
          scheme = env["rack.url_scheme"] == "https" ? "wss" : "ws"
          @url = "#{scheme}://#{env['HTTP_HOST']}#{env['SCRIPT_NAME']}#{env['PATH_INFO']}"
          # A Monitor: the driver is not safe for two threads, and it calls `write` in a call.
          @driver_lock = Monitor.new
          @driver = ::WebSocket::Driver.rack(self, max_length: hub.limits[:max_message_bytes])
          @alive = true
          # A binary frame is not JSON text, so it gets an `invalid-message` error.
          @driver.on(:message) { |event| deliver(event.data.is_a?(String) ? event.data : "") }
          @driver.on(:close) { |event| finish(event.code, event.reason) }
        end

        def start
          super
          @driver_lock.synchronize { @driver.start }
        end

        # The sink of the session.
        def send_text(text)
          @driver_lock.synchronize { @driver.text(text) } unless ended?
        end

        # The close codes that the driver sends. It answers 1002 for another code.
        DRIVER_CODES = [1000, 1001, 1002, 1003, 1007, 1008, 1009, 1010, 1011].freeze
        CLOSE_OPCODE = 0x88
        # A close frame has at most 125 bytes: 2 for the code, and the reason.
        MAX_REASON_BYTES = 123

        # The sink of the session. The driver sends the close frame, then the `close` event of
        # the driver ends the connection.
        def close(code, reason)
          return close_frame(code, reason) unless DRIVER_CODES.include?(code) || code.between?(3000, 4999)

          @driver_lock.synchronize { @driver.close(reason, code) }
        end

        # Sends a ping. A socket that did not answer the ping before it is dead: end it.
        def ping
          return finish(1006, "no pong", clean: false) unless @alive

          @alive = false
          @driver_lock.synchronize { @driver.ping { @alive = true } }
        end

        # The driver writes the handshake and each frame here.
        def write(bytes) = super

        private

        # Writes the close frame itself, for a code that the driver refuses (as 1013, which the
        # Node server sends). A server frame has no mask.
        def close_frame(code, reason)
          payload = [code].pack("n") + reason.to_s.b.byteslice(0, MAX_REASON_BYTES)
          write([CLOSE_OPCODE, payload.bytesize].pack("CC") + payload)
          finish(code, reason)
        end

        def received(data)
          @driver_lock.synchronize { @driver.parse(data) }
        end
      end
    end
  end
end
