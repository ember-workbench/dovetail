// The data of the webhook stories and render tests: plain `webhook-delivery` resources, and a
// live in-page server with a webhook inbox and outbox.
import { tracked } from '@glimmer/tracking'
import { Connection } from '@dovetail-ts/core'
import { LiveWebhooks } from '@dovetail-ts/ember'
import type { WebhookDeliveryAttributes, WebhookDeliveryResource } from '@dovetail-ts/protocol'
import { inPageServer, signWebhook, standardWebhook, webhooks } from '@dovetail-ts/server/browser'

const minute = (m: number) => new Date(Date.UTC(2026, 11, 11, 9, m)).toISOString()

/** A `webhook-delivery` resource. The default is an outbox delivery before its first attempt. */
export function delivery(
  id: string,
  attributes: Partial<WebhookDeliveryAttributes> = {},
): WebhookDeliveryResource {
  return {
    type: 'webhook-delivery',
    id,
    attributes: {
      direction: 'out',
      state: 'pending',
      event: 'invoice.paid',
      peer: 'crm',
      url: 'https://crm.example.com/hooks',
      attempts: 0,
      maxAttempts: 6,
      status: null,
      error: null,
      createdAt: minute(0),
      nextAttemptAt: null,
      finishedAt: null,
      durationMs: null,
      traceparent: null,
      ...attributes,
    },
  }
}

export const pending = delivery('d1', { createdAt: minute(5) })
export const retrying = delivery('d2', {
  state: 'retrying',
  event: 'invoice.sent',
  attempts: 2,
  status: 503,
  error: 'HTTP 503',
  createdAt: minute(4),
  nextAttemptAt: minute(10),
  durationMs: 120,
})
export const delivered = delivery('d3', {
  state: 'delivered',
  attempts: 1,
  status: 200,
  createdAt: minute(3),
  finishedAt: minute(3),
  durationMs: 85,
})
export const failed = delivery('d4', {
  state: 'failed',
  event: 'customer.updated',
  peer: 'warehouse',
  url: 'https://warehouse.example.com/in',
  attempts: 6,
  status: null,
  error: 'No answer in 10 seconds',
  createdAt: minute(2),
  finishedAt: minute(8),
})
export const received = delivery('stripe:evt_1', {
  direction: 'in',
  state: 'delivered',
  event: 'charge.succeeded',
  peer: 'stripe',
  url: null,
  attempts: 1,
  maxAttempts: 1,
  createdAt: minute(1),
  finishedAt: minute(1),
  durationMs: 12,
})
export const receivedFailed = delivery('stripe:evt_2', {
  direction: 'in',
  state: 'failed',
  event: 'charge.refunded',
  peer: 'stripe',
  url: null,
  attempts: 1,
  maxAttempts: 1,
  error: 'The order 18 is not there',
  createdAt: minute(0),
  finishedAt: minute(0),
})

/** A delivery in each state, the newest first. */
export const ALL = [pending, retrying, delivered, failed, received, receivedFailed]

const USER = { id: 'ana' }
const SECRET = 'whsec_ZGVtbyBzZWNyZXQgb2YgdGhlIHN0b3JpZXM='

/**
 * An in-page server with a webhook inbox and outbox, and the live deliveries on a client
 * connection. The receiver of the outbox and the sender of the inbox are in the page: no
 * request leaves it. `receiverIsDown` makes each attempt of the outbox fail.
 */
export class WebhooksDemo {
  /** With true, the receiver of the outbox answers 503. */
  @tracked receiverIsDown = false
  /** The events that the handler of the inbox got. */
  @tracked handled: readonly string[] = []

  readonly page = inPageServer<{ id: string }>({
    authenticate: token => (token === USER.id ? USER : null),
  })
  readonly hooks = webhooks(this.page.server, {
    // One more attempt comes after 3 seconds, and the last one after 6 more.
    backoffMs: [3_000, 6_000],
    canManage: user => user.id === USER.id,
    id: () => `demo-${++this.#count}`,
    // The receiver of the demo: it is in the page.
    fetch: () => Promise.resolve(new Response(null, { status: this.receiverIsDown ? 503 : 204 })),
  })
  readonly connection = new Connection({
    transport: () => this.page.connect(),
    getToken: () => USER.id,
  })
  readonly live = new LiveWebhooks(this.connection, 'webhooks', {
    url: '/dovetail/webhooks',
    getToken: () => USER.id,
    // The requests of the Retry button go to the endpoint of the in-page server.
    fetch: (url, init) => this.hooks.fetch(new Request(new URL(url, 'https://demo.test'), init)),
  })
  #count = 0

  constructor() {
    this.hooks.endpoint('crm', { url: 'https://crm.example.com/hooks', secret: SECRET })
    this.hooks.source('billing', {
      verify: standardWebhook(SECRET),
      handle: webhook => {
        this.handled = [...this.handled, webhook.event ?? webhook.id]
      },
    })
    // The state of a connection is tracked, so it connects after the render that made it.
    void Promise.resolve().then(() => this.connection.connect())
  }

  /** The app sends a webhook to the CRM. */
  send = async (): Promise<void> => {
    await this.hooks.send('crm', { event: 'invoice.paid', payload: { id: this.#count + 1 } })
  }

  /** The billing service sends a signed webhook to the inbox. `id`: send one id two times. */
  receive = async (id = `evt_${++this.#count}`): Promise<Response> => {
    const body = JSON.stringify({ type: 'charge.succeeded', data: { id } })
    const timestamp = Math.floor(Date.now() / 1000)
    return this.hooks.receive(
      'billing',
      new Request('https://demo.test/dovetail/webhooks/billing', {
        method: 'POST',
        body,
        headers: {
          'webhook-id': id,
          'webhook-timestamp': String(timestamp),
          'webhook-signature': await signWebhook({ secret: SECRET, id, timestamp, body }),
        },
      }),
    )
  }

  toggleReceiver = (): void => {
    this.receiverIsDown = !this.receiverIsDown
  }

  stop(): void {
    this.live.destroy()
    this.hooks.stop()
    this.connection.close()
  }
}
