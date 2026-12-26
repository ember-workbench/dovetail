// The `webhook-delivery` resource: one webhook that the app got from another service (the
// inbox), or that the app sends to another service (the outbox). A server sends it through the
// store feed, so the members of a room see each delivery and each attempt. The resource never
// has the body of the webhook, its headers or a secret.
import type { Resource } from './messages'

export const WEBHOOK_DELIVERY_TYPE = 'webhook-delivery'

/** `in`: another service sent it to the app. `out`: the app sends it to another service. */
export const WEBHOOK_DIRECTIONS = ['in', 'out'] as const
export type WebhookDirection = (typeof WEBHOOK_DIRECTIONS)[number]

/**
 * `pending`: no attempt is done yet. `retrying`: an attempt failed, and one more comes.
 * `delivered`: the other side accepted it (out), or the handler of the app is done (in).
 * `failed`: no attempt is left (out), or the handler raised an error (in).
 */
export const WEBHOOK_STATES = ['pending', 'retrying', 'delivered', 'failed'] as const
export type WebhookState = (typeof WEBHOOK_STATES)[number]

/** What a client asks: one more attempt of a delivery. */
export const WEBHOOK_ACTIONS = ['retry'] as const
export type WebhookAction = (typeof WEBHOOK_ACTIONS)[number]

/** The default room of the deliveries. */
export const WEBHOOK_ROOM = 'webhooks'

export type WebhookDeliveryAttributes = {
  direction: WebhookDirection
  state: WebhookState
  /** The kind of event, as `invoice.paid`. Null when the sender did not say. */
  event: string | null
  /** The name of the other side: the source of the inbox, or the endpoint of the outbox. */
  peer: string
  /** The URL of an outbox delivery, with no query and no password. Null for the inbox. */
  url: string | null
  /** The attempts that are done. */
  attempts: number
  /** The most attempts before the delivery fails. */
  maxAttempts: number
  /** The HTTP status of the last attempt of the outbox. Null with no answer, and for the inbox. */
  status: number | null
  /** The message of the last error. */
  error: string | null
  /** An ISO 8601 date-time. */
  createdAt: string
  /** When the next attempt comes, for a delivery that is `retrying`. */
  nextAttemptAt: string | null
  finishedAt: string | null
  /** The time of the last attempt, in milliseconds. */
  durationMs: number | null
  /** The W3C trace context of the code that sent it, or of the request that brought it. */
  traceparent: string | null
}

export interface WebhookDeliveryResource extends Resource {
  type: typeof WEBHOOK_DELIVERY_TYPE
  id: string
  attributes: WebhookDeliveryAttributes
}

/** True for a state that ends a delivery. */
export function isWebhookFinished(state: WebhookState): boolean {
  return state === 'delivered' || state === 'failed'
}

/** True for a resource that is a delivery with a direction and a state that this version knows. */
export function isWebhookDelivery(resource: Resource): resource is WebhookDeliveryResource {
  const attributes = resource.attributes
  return (
    resource.type === WEBHOOK_DELIVERY_TYPE &&
    WEBHOOK_STATES.some(known => known === attributes?.['state']) &&
    WEBHOOK_DIRECTIONS.some(known => known === attributes?.['direction'])
  )
}

/**
 * A URL for a person to read: the origin and the path. The query, the fragment, the user and
 * the password go, because they can have a secret. Null for text that is not a URL.
 */
export function webhookUrlLabel(url: string): string | null {
  try {
    const parsed = new URL(url)
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return null
  }
}
