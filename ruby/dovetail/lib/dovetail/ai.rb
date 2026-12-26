# frozen_string_literal: true

require "json"
require "securerandom"
require_relative "endpoint"
require_relative "resource"
require_relative "telemetry"

module Dovetail
  # Streamed AI responses: a server sends the text of a model to the members of a room, as it
  # comes. A response is an `ai-response` resource in the store feed, so it needs no new message
  # and works on each transport. The module does not call a model: your code reads the stream
  # of your provider, and gives each piece of text to the response.
  #
  #   ai = Dovetail::Ai::Responses.new(server)
  #   ai.stream(rooms: "chat:#{chat.id}", model: model, requester: user) do |response|
  #     client.messages.stream(model: model, max_tokens: 1024, messages: messages).text.each do |text|
  #       response << text
  #     end
  #   end
  module Ai
    TYPE = "ai-response"
    STATES = %w[streaming done failed cancelled].freeze
    ACTIONS = %w[cancel].freeze

    # The response is cancelled, or too long: stop to read the model. `Responses#stream` takes
    # this error, so the block only has to let it go.
    class Cancelled < StandardError
      def initialize(message = "The response is cancelled") = super
    end

    # The default room of a response: only this response goes there.
    def self.room(id)
      raise ArgumentError, "Dovetail::Ai.room needs a response id" if id.to_s.empty?

      "ai:#{id}"
    end

    # The responses in the memory of one process. For one process, and for tests. A store has
    # `save(response, rooms, expires_at)`, `load(id)` (gives `[response, rooms]` or nil),
    # `list(room, now)` (the responses of a room that are not expired, the oldest first),
    # `cancel(id)` (keeps a cancel request) and `cancelled?(id)`.
    class MemoryStore
      def initialize
        @responses = {}
        @cancelled = {}
        @lock = Mutex.new
      end

      def save(response, rooms, expires_at)
        copy = Resource.copy([response, rooms])
        @lock.synchronize { @responses[response["id"]] = [*copy, expires_at] }
      end

      def load(id)
        entry = @lock.synchronize { @responses[id] }
        Resource.copy(entry&.first(2))
      end

      def list(room, now)
        @lock.synchronize do
          @responses.delete_if { |_id, (_response, _rooms, expires_at)| expires_at && expires_at <= now }
          @cancelled.keep_if { |id, _| @responses.key?(id) }
          found = @responses.values.select { |_response, rooms, _| rooms.include?(room) }
          found.map { |response, _, _| Resource.copy(response) }
        end
      end

      def cancel(id) = @lock.synchronize { @cancelled[id] = true }
      def cancelled?(id) = @lock.synchronize { @cancelled.key?(id) }
    end

    # One response. `<<` (or `append`) adds text, and `finish`, `fail` or `cancel` ends it.
    class Response
      attr_reader :id

      def initialize(owner, response, rooms)
        @owner = owner
        @response = response
        @rooms = rooms
        @id = response["id"]
        @waiting = +""
        @sent_at = nil
        @lock = Mutex.new
      end

      # The response as it is now, with its whole text.
      def resource = @response

      # The whole text until now.
      def text = attributes["text"]

      def cancelled? = attributes["state"] == "cancelled"
      def finished? = attributes["state"] != "streaming"

      # Adds text to the response. Raises `Cancelled` when the response is cancelled or too
      # long, so the code that reads the model stops.
      def append(text)
        @lock.synchronize { add(text.to_s) }
        self
      end
      alias << append

      # The model is done. `usage` has `input_tokens` and `output_tokens`.
      def finish(stop_reason: nil, usage: nil)
        settle("done") do |a|
          a["stopReason"] = stop_reason.to_s if stop_reason
          a["usage"] = usage_of(usage) if usage
        end
      end

      def fail(error)
        # The message only: a backtrace can show paths and data of the server.
        settle("failed") { |a| a["error"] = error.is_a?(Exception) ? error.message : error.to_s }
      end

      def cancel = settle("cancelled")

      private

      def attributes = @response["attributes"]

      # Ends the response, unless it has its end. The block sets the last attributes.
      def settle(state, &)
        @lock.synchronize { close(state, &) unless finished? }
      end

      def add(text)
        raise Cancelled if cancelled?
        return if finished? || text.empty?

        taken = text[0, [@owner.max_length - attributes["text"].size, 0].max]
        attributes["text"] += taken
        @waiting << taken
        stop_at_max_length if taken.size < text.size
        flush unless @sent_at && @owner.time - @sent_at < @owner.throttle
      end

      def stop_at_max_length
        attributes["stopReason"] = "max_length"
        close("done")
        raise Cancelled, "The response is too long"
      end

      # Sends the text that waits. Another process can ask to cancel: this process sees it here.
      def flush
        @sent_at = @owner.time
        attributes["seq"] += 1
        @owner.publish(@response, @rooms, @waiting.dup)
        @waiting.clear
        return unless @owner.cancel_asked?(@id)

        close("cancelled")
        raise Cancelled
      end

      def close(state)
        yield attributes if block_given?
        attributes.merge!("state" => state, "finishedAt" => @owner.timestamp, "seq" => attributes["seq"] + 1)
        @waiting.clear
        @owner.publish(@response, @rooms, nil)
        @owner.closed(@id)
      end

      def usage_of(usage)
        usage = usage.to_h.transform_keys(&:to_s)
        { "inputTokens" => usage["input_tokens"] || usage["inputTokens"],
          "outputTokens" => usage["output_tokens"] || usage["outputTokens"] }
      end
    end

    # Streamed AI responses on a Dovetail server.
    class Responses
      attr_reader :server, :throttle, :max_length

      # `throttle`: the shortest time in seconds between two messages with new text of one
      # response. `keep`: the seconds that a finished response stays for a member that joins
      # later. `max_length`: the most characters of a response. `store`: with more than one
      # process, a store that the processes share. `can_cancel`: a proc that gets
      # `(user, response)` and says if the user can stop a response that another user asked for
      # (default: no other user can). `provider`: the provider of the model, for the span.
      # `otel`: the OpenTelemetry API (default: the `OpenTelemetry` module, when the app loaded
      # it), and `context` its `Context` class.
      # skillsaw-exempt CQ-PARAM: Public API. Each parameter is a keyword option.
      def initialize(server, throttle: 0.05, keep: 300, max_length: 1_000_000, store: MemoryStore.new,
                     clock: -> { Time.now }, id: -> { SecureRandom.uuid }, can_cancel: nil, provider: nil,
                     otel: :default, context: nil)
        @server = server
        @throttle = throttle
        @keep = keep
        @max_length = max_length
        @store = store
        @clock = clock
        @make_id = id
        @can_cancel = can_cancel
        @provider = provider
        @telemetry = Telemetry.new(otel, context: context)
        @open = {}
        @lock = Mutex.new
        @stop = server.snapshot { |room, _user| @store.list(room, time).map { |response| { "data" => response } } }
      end

      # Starts a response and publishes it. `rooms`: the rooms that get the response (default:
      # the room of the response, `ai:<id>`). `requester`: the user that asked; that user can
      # stop the response. `metadata`: data of your app, which each member of the room reads.
      def start(id: nil, rooms: nil, model: nil, requester: nil, metadata: {}, traceparent: nil)
        id = (id || @make_id.call).to_s
        rooms = rooms.nil? ? [Ai.room(id)] : Array(rooms).map(&:to_s)
        resource = {
          "type" => TYPE, "id" => id,
          "attributes" => {
            "state" => "streaming", "seq" => 0, "text" => +"", "delta" => nil, "model" => model&.to_s,
            "startedAt" => timestamp, "finishedAt" => nil, "error" => nil, "stopReason" => nil, "usage" => nil,
            "metadata" => JSON.parse(JSON.generate(metadata)), "traceparent" => traceparent || @telemetry.traceparent
          },
          "relationships" => {
            "requester" => { "data" => requester && Resource.user(requester) }
          }
        }
        response = Response.new(self, resource, rooms)
        @lock.synchronize { @open[id] = response }
        publish(resource, rooms, nil)
        response
      end

      # Runs the work of a response: it starts the response, gives it to the block, and finishes
      # it. The block adds the text (`response << text`), or gives an `Enumerator` of text. A
      # hash that the block gives, with `stop_reason` and `usage`, goes to `finish`. The response
      # fails when the block raises, and the error goes on. A cancel ends the block with no error.
      def stream(**init, &work)
        id = (init[:id] || @make_id.call).to_s
        @telemetry.continue(init[:traceparent]) do
          @telemetry.span(init[:model] ? "chat #{init[:model]}" : "chat", span_attributes(id, init[:model])) do |span|
            # In a span, the trace of the response is the span: `traceparent` comes from the active context.
            response = start(**(span ? init.except(:traceparent) : init), id: id)
            begin
              perform(response, &work)
            ensure
              describe(span, response.resource["attributes"]) if span
            end
          end
        end
      end

      # Stops a response. In the process that writes it, it stops at once. From another process,
      # it stops at the next message of the response. False when there is no such response in
      # work.
      def cancel(id)
        local = @lock.synchronize { @open[id.to_s] }
        if local
          local.cancel
          return true
        end
        response, = @store.load(id.to_s)
        return false unless response && response["attributes"]["state"] == "streaming"

        @store.cancel(id.to_s)
        true
      end

      # A response, with its whole text until now.
      def get(id)
        local = @lock.synchronize { @open[id.to_s] }
        local ? local.resource : @store.load(id.to_s)&.first
      end

      # True when `user` can stop the response: the user that asked, or a user of `can_cancel`.
      def can_cancel?(user, response)
        asked = response["relationships"]["requester"]["data"]
        (asked && asked["id"] == Resource.user_id(user)) || @can_cancel&.call(user, response) == true
      end

      # Removes the snapshot provider.
      def stop = @stop.call

      # For the responses.
      def time = @clock.call
      def timestamp = Resource.iso(time)
      def cancel_asked?(id) = @store.cancelled?(id)
      def closed(id) = @lock.synchronize { @open.delete(id) }

      # Stores the response, and sends a message: the whole text, or only `delta`.
      def publish(response, rooms, delta)
        finished = response["attributes"]["state"] != "streaming"
        @store.save(response, rooms, finished ? time + @keep : nil)
        sent = Resource.copy(response)
        sent["attributes"].merge!("text" => nil, "delta" => delta) if delta
        Resource.publish(@server, rooms, sent)
      end

      private

      def perform(response)
        result = yield response
        result.each { |text| response << text } if result.is_a?(Enumerator)
        result.is_a?(Hash) ? response.finish(**result.transform_keys(&:to_sym).slice(:stop_reason, :usage)) : response.finish
        response.resource
      rescue Cancelled
        response.resource
      rescue StandardError => e
        response.fail(e)
        raise
      end

      def span_attributes(id, model)
        { "gen_ai.operation.name" => "chat", "dovetail.ai.id" => id,
          "gen_ai.provider.name" => @provider&.to_s, "gen_ai.request.model" => model&.to_s }.compact
      end

      # The span has numbers and names only, and never the text of the response.
      def describe(span, attributes)
        span.set_attribute("dovetail.ai.state", attributes["state"])
        span.set_attribute("gen_ai.response.finish_reasons", [attributes["stopReason"]]) if attributes["stopReason"]
        usage = attributes["usage"] || {}
        span.set_attribute("gen_ai.usage.input_tokens", usage["inputTokens"]) if usage["inputTokens"]
        span.set_attribute("gen_ai.usage.output_tokens", usage["outputTokens"]) if usage["outputTokens"]
      end
    end
  end

  # The HTTP endpoint of the AI responses as a Rack app, as the Node server has it:
  #
  #   POST /   { "action": "cancel", "id": ... }
  #
  # The user comes from the `Authorization: Bearer <token>` header and the `authenticate` hook.
  # Only the user that asked for the response can stop it, or a user of the `can_cancel` rule.
  # The answer is 200 with the response (`data`).
  class AiApp
    include Endpoint

    # The most bytes of a request body.
    MAX_BODY = 4096

    # `ai` is a Dovetail::Ai::Responses, or a proc that gives it.
    def initialize(ai)
      @ai = ai
    end

    def call(env)
      serve(env, @ai, MAX_BODY) do |ai, user, id|
        response = ai.get(id)
        next refuse(404) unless response
        next refuse(403) unless ai.can_cancel?(user, response)

        ai.cancel(id)
        answer(200, { "data" => ai.get(id) || response })
      end
    end

    private

    def parse(text) = id_of(text, Ai::ACTIONS)
  end
end
