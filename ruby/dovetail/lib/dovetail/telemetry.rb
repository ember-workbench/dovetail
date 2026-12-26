# frozen_string_literal: true

module Dovetail
  # The spans and the traces of the modules, with the OpenTelemetry API of the app. With no API,
  # each method only runs its block.
  #
  # @api private
  class Telemetry
    # The API to use: `:default` is the `OpenTelemetry` module, when the app loaded it.
    def self.api(otel)
      return otel unless otel == :default

      ::OpenTelemetry if defined?(::OpenTelemetry)
    end

    # `context`: the `Context` class of the API (default: the one in the API).
    def initialize(otel, context: nil)
      @otel = Telemetry.api(otel)
      @context = context || (@otel::Context if constant?(:Context))
    end

    # The `traceparent` of the active span, or nil.
    def traceparent
      return nil unless @otel

      carrier = {}
      @otel.propagation.inject(carrier)
      carrier["traceparent"]
    end

    # Runs the block in a span. The block gets the span, or nil with no API.
    def span(name, attributes, &)
      return yield(nil) unless @otel

      @otel.tracer_provider.tracer("dovetail").in_span(name, attributes: attributes, &)
    end

    # Runs the block in the trace of `traceparent`, when there is one.
    def continue(traceparent, &)
      return yield unless @otel && @context && traceparent

      @context.with_current(@otel.propagation.extract({ "traceparent" => traceparent }), &)
    end

    # Sets the error status of a span, with the real OpenTelemetry API.
    def mark_error(span, message)
      span.status = @otel::Trace::Status.error(message) if constant?(:Trace)
    end

    private

    def constant?(name) = @otel.respond_to?(:const_defined?) && @otel.const_defined?(name)
  end
end
