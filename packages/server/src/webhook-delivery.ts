// The delivery resources of the webhooks: how to make one, and its span.
import { WEBHOOK_DELIVERY_TYPE } from '@dovetail-ts/protocol'
import type { WebhookDeliveryAttributes, WebhookDeliveryResource } from '@dovetail-ts/protocol'
import { startSpan } from './trace'
import type { OtelApi, OtelSpan } from './trace'

export const iso = (at: number) => new Date(at).toISOString()

type NewDelivery = Pick<
  WebhookDeliveryAttributes,
  'direction' | 'event' | 'peer' | 'url' | 'maxAttempts' | 'createdAt' | 'traceparent'
>

/** A delivery with no attempt. */
export const newDelivery = (id: string, given: NewDelivery): WebhookDeliveryResource => ({
  type: WEBHOOK_DELIVERY_TYPE,
  id,
  attributes: {
    direction: given.direction,
    state: 'pending',
    event: given.event,
    peer: given.peer,
    url: given.url,
    attempts: 0,
    maxAttempts: given.maxAttempts,
    status: null,
    error: null,
    createdAt: given.createdAt,
    nextAttemptAt: null,
    finishedAt: null,
    durationMs: null,
    traceparent: given.traceparent,
  },
})

/** The attributes of a span. It has ids and names only, and never the body of a webhook. */
function spanAttributes({ id, attributes: a }: WebhookDeliveryResource) {
  const attributes: Record<string, string | number> = {
    'dovetail.webhook.id': id,
    'dovetail.webhook.direction': a.direction,
    'dovetail.webhook.peer': a.peer,
    'dovetail.webhook.attempt': a.attempts,
  }
  if (a.event) attributes['dovetail.webhook.event'] = a.event
  return attributes
}

/**
 * Runs `run` in a span that continues the trace of the delivery. The span gets the end of the
 * delivery. With no API, it only runs.
 */
export function inDeliverySpan(
  otel: OtelApi | undefined,
  name: string,
  delivery: WebhookDeliveryResource,
  run: (span: OtelSpan | undefined) => Promise<void>,
): Promise<void> {
  if (!otel) return run(undefined)
  const a = delivery.attributes
  const attributes = spanAttributes(delivery)
  return startSpan(otel, { name, attributes, traceparent: a.traceparent }, async span => {
    try {
      return await run(span)
    } finally {
      span.setAttribute('dovetail.webhook.state', a.state)
      if (a.status !== null) span.setAttribute('http.response.status_code', a.status)
      if (a.error !== null) span.setStatus({ code: otel.SpanStatusCode.ERROR, message: a.error })
      span.end()
    }
  })
}
