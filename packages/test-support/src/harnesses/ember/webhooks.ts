import { ByTestId, Harness, testId } from '@harnessed-ts/core'
import type { Query } from '@harnessed-ts/core'
import { DovetailHarness } from '../../dovetail-harness'

const textOf = async (query: Query): Promise<string | null> =>
  (await query.isAbsent()) ? null : (await query.text()).trim()

/**
 * One delivery of `<Dovetail::WebhookLog>`. `state()` is the state of the delivery: `pending`,
 * `retrying`, `delivered` or `failed`.
 */
@Harness({ host: testId('dovetail-webhook') })
export class WebhookDeliveryHarness extends DovetailHarness {
  @ByTestId('dovetail-webhook-name') private accessor nameText!: Query
  @ByTestId('dovetail-webhook-direction') private accessor directionText!: Query
  @ByTestId('dovetail-webhook-peer') private accessor peerText!: Query
  @ByTestId('dovetail-webhook-state') private accessor stateBadge!: Query
  @ByTestId('dovetail-webhook-url') private accessor urlText!: Query
  @ByTestId('dovetail-webhook-attempts') private accessor attemptsText!: Query
  @ByTestId('dovetail-webhook-status') private accessor statusText!: Query
  @ByTestId('dovetail-webhook-next') private accessor nextText!: Query
  @ByTestId('dovetail-webhook-error') private accessor errorText!: Query
  @ByTestId('dovetail-webhook-more') private accessor moreContent!: Query
  @ByTestId('dovetail-webhook-retry') private accessor retryButton!: Query

  /** The event of the webhook, as "invoice.paid". */
  async name(): Promise<string> {
    return (await this.nameText.text()).trim()
  }

  /** `in` for a webhook that the app got, and `out` for one that the app sends. */
  async direction(): Promise<string | null> {
    return this.self.attribute('data-direction')
  }

  /** The text of the direction, as "Received" or "Sent". */
  async directionLabel(): Promise<string> {
    return (await this.directionText.text()).trim()
  }

  /** The name of the other side: the source or the endpoint. */
  async peer(): Promise<string> {
    return (await this.peerText.text()).trim()
  }

  /** The text of the state, as "Delivered" or "Retrying". */
  async stateLabel(): Promise<string> {
    return (await this.stateBadge.text()).trim()
  }

  /** The URL of an outbox delivery. Null for the inbox. */
  async url(): Promise<string | null> {
    return textOf(this.urlText)
  }

  /** The attempts, as "Attempt 2 of 6". Null before the first attempt, and for the inbox. */
  async attempts(): Promise<string | null> {
    return textOf(this.attemptsText)
  }

  /** The HTTP status of the last attempt, as "HTTP 503". Null when there is none. */
  async status(): Promise<string | null> {
    return textOf(this.statusText)
  }

  /** The time of the next attempt, as "Next attempt: 9:05". Null when no attempt waits. */
  async nextAttempt(): Promise<string | null> {
    return textOf(this.nextText)
  }

  /** The last error. Null when the delivery has none. */
  async error(): Promise<string | null> {
    return textOf(this.errorText)
  }

  /** The text of the content that the block of the app added. Null with no block. */
  async more(): Promise<string | null> {
    return (await textOf(this.moreContent))?.replace(/\s+/g, ' ') ?? null
  }

  /** True when the delivery has a Retry button. */
  async canRetry(): Promise<boolean> {
    return !(await this.retryButton.isAbsent())
  }

  /** The accessible name of the Retry button, as "Retry invoice.paid". */
  async retryLabel(): Promise<string | null> {
    return this.retryButton.attribute('aria-label')
  }

  async retry(): Promise<void> {
    await this.retryButton.click()
  }
}

/** `<Dovetail::WebhookLog>`: the webhooks of the app. `state()` is `empty` or `ready`. */
@Harness({ host: testId('dovetail-webhook-log') })
export class WebhookLogHarness extends DovetailHarness {
  @ByTestId('dovetail-webhook-name') private accessor nameTexts!: Query
  @ByTestId('dovetail-webhook-log-empty') private accessor emptyState!: Query
  @ByTestId('dovetail-webhook-log-status') private accessor statusRegion!: Query

  /** The delivery at `index`, top to bottom. */
  delivery(index: number): WebhookDeliveryHarness {
    return this.childHarness(WebhookDeliveryHarness).nth(index)
  }

  /** The events of the deliveries, top to bottom. */
  async names(): Promise<string[]> {
    return (await this.nameTexts.texts()).map(name => name.trim())
  }

  /** The states of the deliveries, top to bottom. */
  async states(): Promise<(string | null)[]> {
    return this.childHarness(WebhookDeliveryHarness).map(delivery => delivery.state())
  }

  /** The text of the empty state, or null when the log has deliveries. */
  async emptyText(): Promise<string | null> {
    if (await this.emptyState.isAbsent()) return null
    return (await this.emptyState.text()).replace(/\s+/g, ' ').trim()
  }

  /** The text of the hidden live region, as "invoice.paid: Delivered". */
  async announcement(): Promise<string> {
    return (await this.statusRegion.text()).trim()
  }
}
