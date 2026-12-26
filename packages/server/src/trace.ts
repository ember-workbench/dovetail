// The OpenTelemetry part that the server modules share. The server does not depend on the API:
// the app gives it. With no API, each function here only runs the work.

/** A span of OpenTelemetry, as far as the modules use it. */
export interface OtelSpan {
  setAttribute(key: string, value: string | number | boolean | string[]): unknown
  recordException(error: Error): unknown
  setStatus(status: { code: number; message?: string }): unknown
  end(): void
}

/**
 * The OpenTelemetry API, as far as the modules use it. Give the module itself:
 * `import * as otel from '@opentelemetry/api'`. With no SDK, each call does nothing.
 */
export interface OtelApi {
  trace: {
    getTracer(
      name: string,
      version?: string,
    ): {
      startActiveSpan<T>(
        name: string,
        options: { attributes?: Record<string, string | number | boolean | string[]> },
        context: never,
        run: (span: OtelSpan) => T,
      ): T
    }
  }
  context: { active(): unknown }
  propagation: {
    inject(context: never, carrier: Record<string, string>): void
    extract(context: never, carrier: Record<string, string>): unknown
  }
  SpanStatusCode: { ERROR: number }
}

export interface SpanInit {
  name: string
  attributes: Record<string, string | number>
  /** The W3C trace context that the span continues. Default: the active context. */
  traceparent?: string | null | undefined
}

/** The W3C trace context of the active span: `given` when there is one, null with no API. */
export function traceparentOf(
  otel: Pick<OtelApi, 'context' | 'propagation'> | undefined,
  given?: string,
): string | null {
  if (given !== undefined) return given
  if (!otel) return null
  const carrier: Record<string, string> = {}
  otel.propagation.inject(otel.context.active() as never, carrier)
  return carrier['traceparent'] ?? null
}

/** Runs `run` in a new active span. `run` must end the span. */
export function startSpan<T>(
  otel: OtelApi,
  { name, attributes, traceparent }: SpanInit,
  run: (span: OtelSpan) => Promise<T>,
): Promise<T> {
  const active = otel.context.active()
  const parent = traceparent ? otel.propagation.extract(active as never, { traceparent }) : active
  return otel.trace
    .getTracer('@dovetail-ts/server')
    .startActiveSpan(name, { attributes }, parent as never, run)
}

/** Runs `run` in a span that ends with it. The span has the error when `run` throws. */
export async function inSpan<T>(
  otel: OtelApi | undefined,
  init: SpanInit,
  run: (span: Pick<OtelSpan, 'setAttribute'>) => Promise<T>,
): Promise<T> {
  if (!otel) return run({ setAttribute: () => undefined })
  return startSpan(otel, init, async span => {
    try {
      return await run(span)
    } catch (error) {
      const known = error instanceof Error ? error : new Error(String(error))
      span.recordException(known)
      span.setStatus({ code: otel.SpanStatusCode.ERROR, message: known.message })
      throw error
    } finally {
      span.end()
    }
  })
}
