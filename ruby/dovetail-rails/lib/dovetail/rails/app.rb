# frozen_string_literal: true

module Dovetail
  module Rails
    # The HTTP routes of Dovetail as one Rack app, with the routes of the Node server
    # (ADR 0032). Mount it in the routes: `mount Dovetail::Rails.app => "/dovetail"`.
    #
    # - `GET /ws`: the WebSocket endpoint.
    # - `GET /sse` and `POST /sse`: the SSE endpoint. Each POST names its stream in the
    #   `Dovetail-Connection` header, and has the `Authorization` header of the stream.
    # - `GET /notifications` and `POST /notifications/read-all`: the notification endpoints.
    # - `POST /locks`: the record locks (`Dovetail::LocksApp`).
    # - `POST /comments`: the comments (`Dovetail::CommentsApp`).
    # - `POST /ai`: the cancel of a streamed AI response (`Dovetail::AiApp`).
    # - `POST /webhooks/<source>` and `POST /webhooks`: the webhook inbox and the retry of a
    #   delivery (`Dovetail::WebhooksApp`).
    # - `POST /support`: the support chat (`Dovetail::SupportApp`).
    #
    # The Rack server must give the socket of a request (`rack.hijack`), as Puma does.
    class App
      JSON_API = { "content-type" => "application/vnd.api+json" }.freeze
      SSE_HEADERS = { "content-type" => "text/event-stream", "cache-control" => "no-cache",
                      "x-accel-buffering" => "no" }.freeze

      # `hub` is a proc that gives the Endpoints::Hub.
      def initialize(hub, notifications, locks = nil, comments = nil, ai = nil, webhooks = nil,
                     support = nil)
        @hub = hub
        @notifications = notifications
        @locks = locks
        @comments = comments
        @ai = ai
        @webhooks = webhooks
        @support = support
      end

      def call(env)
        path = env["PATH_INFO"].to_s.delete_suffix("/")
        case [env["REQUEST_METHOD"], path]
        in ["GET", "/ws"] then web_socket(env)
        in ["GET", "/sse"] then stream(env)
        in ["POST", "/sse"] then post(env)
        in [_, "/locks"] if @locks then @locks.call(env)
        in [_, "/comments"] if @comments then @comments.call(env)
        in [_, "/ai"] if @ai then @ai.call(env)
        in [_, "/support"] if @support then @support.call(env)
        else
          nested(env, path)
        end
      end

      # The apps that have paths below their own path.
      def nested(env, path)
        name, app = { "/webhooks" => @webhooks, "/notifications" => @notifications }.find do |prefix, _app|
          path == prefix || path.start_with?("#{prefix}/")
        end
        return error(404, "Not found") unless app

        app.call(env.merge("PATH_INFO" => path.delete_prefix(name), "SCRIPT_NAME" => "#{env['SCRIPT_NAME']}#{name}"))
      end

      private

      def hub = @hub.call

      def web_socket(env)
        return error(426, "Upgrade Required") unless ::WebSocket::Driver.websocket?(env)
        return error(500, "The Rack server does not give the socket") unless env["rack.hijack"]

        full = hub.full?
        connection = Endpoints::WebSocketConnection.new(hub, env["rack.hijack"].call, env)
        connection.start
        # A WebSocket over the limit closes with 1013, as on the Node server.
        connection.session.close(1013, "too many connections") if full
        [-1, {}, []]
      end

      def stream(env)
        return error(503, "Too many connections") if hub.full?
        return error(500, "The Rack server does not give the socket") unless env["rack.hijack"]

        auth = digest(env)
        # The Rack server writes the status and the headers (with the headers of the middleware,
        # as CORS), and then it gives the socket.
        start = ->(io) { Endpoints::SseConnection.new(hub, io, auth).start }
        [200, SSE_HEADERS.merge("rack.hijack" => start), []]
      end

      def post(env)
        max = hub.limits[:max_message_bytes]
        text = env["rack.input"]&.read(max + 1).to_s
        return error(413, "Payload Too Large") if text.bytesize > max

        status = hub.post(env["HTTP_DOVETAIL_CONNECTION"].to_s, digest(env), text.force_encoding(Encoding::UTF_8))
        return [202, {}, []] if status == 202

        error(status, status == 404 ? "Not found" : "Forbidden")
      end

      # The streams and the pubsub keep only the SHA-256 of an `Authorization` header.
      def digest(env) = Digest::SHA256.hexdigest(env["HTTP_AUTHORIZATION"].to_s)

      def error(status, title)
        [status, JSON_API.dup, [JSON.generate("errors" => [{ "status" => status.to_s, "title" => title }])]]
      end
    end
  end
end
