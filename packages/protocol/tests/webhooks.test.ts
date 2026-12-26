import { describe, expect, it } from 'vitest'
import {
  WEBHOOK_ROOM,
  isWebhookDelivery,
  isWebhookFinished,
  webhookUrlLabel,
} from '../src/index.ts'
import type { WebhookDeliveryResource } from '../src/index.ts'

const delivery: WebhookDeliveryResource = {
  type: 'webhook-delivery',
  id: 'd1',
  attributes: {
    direction: 'out',
    state: 'pending',
    event: 'invoice.paid',
    peer: 'billing',
    url: 'https://hooks.example.com/in',
    attempts: 0,
    maxAttempts: 6,
    status: null,
    error: null,
    createdAt: '2026-12-11T09:00:00.000Z',
    nextAttemptAt: null,
    finishedAt: null,
    durationMs: null,
    traceparent: null,
  },
}

describe('the webhook-delivery resource', () => {
  it('has one room for the deliveries by default', () => {
    expect(WEBHOOK_ROOM).toBe('webhooks')
  })

  it('knows a delivery with a direction and a state of this version', () => {
    expect(isWebhookDelivery(delivery)).toBe(true)
    expect(isWebhookDelivery({ ...delivery, type: 'job' })).toBe(false)
    const other = { ...delivery, attributes: { ...delivery.attributes, state: 'lost' } }
    expect(isWebhookDelivery(other)).toBe(false)
    const sideways = { ...delivery, attributes: { ...delivery.attributes, direction: 'up' } }
    expect(isWebhookDelivery(sideways)).toBe(false)
  })

  it('knows the states that end a delivery', () => {
    expect(isWebhookFinished('pending')).toBe(false)
    expect(isWebhookFinished('retrying')).toBe(false)
    expect(isWebhookFinished('delivered')).toBe(true)
    expect(isWebhookFinished('failed')).toBe(true)
  })

  it('shows a URL with no query, no fragment and no password', () => {
    expect(webhookUrlLabel('https://ana:secret@hooks.example.com/in/7?token=abc#x')).toBe(
      'https://hooks.example.com/in/7',
    )
    expect(webhookUrlLabel('not a url')).toBeNull()
  })
})
