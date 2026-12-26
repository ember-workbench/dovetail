import Component from '@glimmer/component'
import type { TOC } from '@ember/component/template-only'
import { fn } from '@ember/helper'
import { on } from '@ember/modifier'
import { Badge, Button } from '@ember-joinery/ember'
import type { WebhookDeliveryResource } from '@dovetail-ts/protocol'
import { VISUALLY_HIDDEN } from '../../-private/visually-hidden.ts'
import EmptyNotice from '../../-private/empty-notice.gts'
import { browserTime } from '../../-private/browser-time.ts'
import { translate, type Translate } from '../../i18n.ts'
import { messages } from '../../messages.ts'

export interface WebhookLogSignature {
  Args: {
    /** The deliveries, as `LiveWebhooks.deliveries` gives them (`dovetail.webhooks(this)`). */
    deliveries: readonly WebhookDeliveryResource[]
    /**
     * With it, a delivery that failed or waits for its next attempt has a Retry button, which
     * calls it with the id of the delivery. Give `live.retry` of a `LiveWebhooks`.
     */
    onRetry?: (id: string) => unknown
    /** The text of a time. The default is the date and time in the locale of the browser. */
    formatTime?: (iso: string) => string
  }
  Blocks: {
    /** More content below each delivery, as a link to its trace. */
    default: [delivery: WebhookDeliveryResource]
  }
  Element: HTMLElement
}

const STATE_MESSAGES = {
  pending: messages.webhookPending,
  retrying: messages.webhookRetrying,
  delivered: messages.webhookDelivered,
  failed: messages.webhookFailed,
}

const BADGES = {
  pending: 'outline',
  retrying: 'secondary',
  delivered: 'default',
  // Not `destructive`: its text has too little contrast at this size. The error text is red.
  failed: 'outline',
} as const

/** The direction, the name and the state of a delivery. */
const DeliveryHeader: TOC<{ Args: { view: WebhookLog; delivery: WebhookDeliveryResource } }> =
  <template>
    <header style='display:flex;align-items:center;justify-content:space-between;gap:0.5rem'>
      <span style='display:inline-flex;align-items:baseline;gap:0.5rem;min-width:0'>
        <span
          style='font-size:0.75rem;color:var(--muted-foreground)'
          data-test-dovetail-webhook-direction
        >{{@view.direction @delivery}}</span>
        <span
          style='font-size:0.875rem;font-weight:500;overflow-wrap:anywhere'
          data-test-dovetail-webhook-name
        >{{@view.name @delivery}}</span>
        <span
          style='font-size:0.8125rem;color:var(--muted-foreground)'
          data-test-dovetail-webhook-peer
        >{{@delivery.attributes.peer}}</span>
      </span>
      <span style='display:inline-flex;align-items:center;gap:0.5rem'>
        <Badge
          @variant={{@view.badge @delivery}}
          data-test-dovetail-webhook-state
        >{{@view.stateLabel @delivery}}</Badge>
        {{#if (@view.canRetry @delivery)}}
          <Button
            @variant='ghost'
            @size='sm'
            type='button'
            aria-label={{@view.retryLabel @delivery}}
            data-test-dovetail-webhook-retry
            {{on 'click' (fn @view.retry @delivery.id)}}
          >{{@view.t messages.webhookRetry}}</Button>
        {{/if}}
      </span>
    </header>
  </template>

/** The URL and the attempts of a delivery. */
const DeliveryDetails: TOC<{ Args: { view: WebhookLog; delivery: WebhookDeliveryResource } }> =
  <template>
    <p
      style='display:flex;flex-wrap:wrap;gap:0.25rem 0.75rem;margin:0;font-size:0.8125rem;color:var(--muted-foreground)'
    >
      {{#if @delivery.attributes.url}}
        <span
          style='overflow-wrap:anywhere'
          data-test-dovetail-webhook-url
        >{{@delivery.attributes.url}}</span>
      {{/if}}
      {{#if (@view.attempts @delivery)}}
        <span data-test-dovetail-webhook-attempts>{{@view.attempts @delivery}}</span>
      {{/if}}
      {{#if (@view.status @delivery)}}
        <span data-test-dovetail-webhook-status>{{@view.status @delivery}}</span>
      {{/if}}
      {{#if @delivery.attributes.nextAttemptAt}}
        <time
          datetime={{@delivery.attributes.nextAttemptAt}}
          data-test-dovetail-webhook-next
        >{{@view.next @delivery}}</time>
      {{/if}}
    </p>
  </template>

/** One delivery. The block goes at its end. */
const Delivery: TOC<{
  Args: { view: WebhookLog; delivery: WebhookDeliveryResource }
  Blocks: { default: [] }
}> = <template>
  <li>
    <article
      aria-label={{@view.name @delivery}}
      data-test-dovetail-webhook
      data-state={{@delivery.attributes.state}}
      data-direction={{@delivery.attributes.direction}}
      style='display:grid;gap:0.25rem'
    >
      <DeliveryHeader @view={{@view}} @delivery={{@delivery}} />
      <DeliveryDetails @view={{@view}} @delivery={{@delivery}} />
      {{#if @delivery.attributes.error}}
        <p
          style='margin:0;font-size:0.8125rem;color:var(--destructive);overflow-wrap:anywhere'
          data-test-dovetail-webhook-error
        >{{@delivery.attributes.error}}</p>
      {{/if}}
      {{yield}}
    </article>
  </li>
</template>

/**
 * The webhooks that the app gets and sends, live: each one with its direction, its state, its
 * attempts and its last error. Its `data-state` is `empty` or `ready`. A hidden live region
 * says the newest change.
 */
export default class WebhookLog extends Component<WebhookLogSignature> {
  t: Translate = (message, values) => translate(this, message, values)

  time = (iso: string): string => (this.args.formatTime ?? browserTime)(iso)

  name = (delivery: WebhookDeliveryResource): string =>
    delivery.attributes.event ?? this.t(messages.webhookNoEvent)

  direction = (delivery: WebhookDeliveryResource): string =>
    this.t(delivery.attributes.direction === 'in' ? messages.webhookIn : messages.webhookOut)

  stateLabel = (delivery: WebhookDeliveryResource): string =>
    this.t(STATE_MESSAGES[delivery.attributes.state])

  badge = (delivery: WebhookDeliveryResource) => BADGES[delivery.attributes.state]

  /** The attempts of an outbox delivery that had one. The inbox has one attempt. */
  attempts = (delivery: WebhookDeliveryResource): string => {
    const { direction, attempts, maxAttempts } = delivery.attributes
    if (direction === 'in' || attempts === 0) return ''
    return this.t(messages.webhookAttempts, { attempts, max: maxAttempts })
  }

  status = (delivery: WebhookDeliveryResource): string => {
    const { status } = delivery.attributes
    return status === null ? '' : this.t(messages.webhookStatus, { status })
  }

  next = (delivery: WebhookDeliveryResource): string => {
    const { nextAttemptAt } = delivery.attributes
    return nextAttemptAt === null
      ? ''
      : this.t(messages.webhookNext, { time: this.time(nextAttemptAt) })
  }

  /** With `@onRetry`, a delivery that failed or waits for its next attempt has the button. */
  canRetry = (delivery: WebhookDeliveryResource): boolean => {
    const { state } = delivery.attributes
    return Boolean(this.args.onRetry) && (state === 'failed' || state === 'retrying')
  }

  retryLabel = (delivery: WebhookDeliveryResource): string =>
    this.t(messages.webhookRetryLabel, { name: this.name(delivery) })

  /** The deliveries are the newest first, so the first one has the newest change of a new list. */
  get announcement(): string {
    const [newest] = this.args.deliveries
    if (!newest) return ''
    return this.t(messages.webhookAnnouncement, {
      name: this.name(newest),
      state: this.stateLabel(newest),
    })
  }

  retry = (id: string) => void this.args.onRetry?.(id)

  <template>
    <section
      aria-label={{this.t messages.webhookLogLabel}}
      data-test-dovetail-webhook-log
      data-state={{if @deliveries.length 'ready' 'empty'}}
      style='display:grid;gap:0.75rem;color:var(--foreground)'
      ...attributes
    >
      {{#if @deliveries.length}}
        <ul style='display:grid;gap:0.75rem;margin:0;padding:0;list-style:none'>
          {{#each @deliveries key='id' as |delivery|}}
            <Delivery @view={{this}} @delivery={{delivery}}>
              {{#if (has-block)}}
                <div data-test-dovetail-webhook-more>{{yield delivery}}</div>
              {{/if}}
            </Delivery>
          {{/each}}
        </ul>
      {{else}}
        <EmptyNotice
          @title={{this.t messages.webhookEmptyTitle}}
          @description={{this.t messages.webhookEmptyDescription}}
          data-test-dovetail-webhook-log-empty
        />
      {{/if}}
      <p
        role='status'
        style={{VISUALLY_HIDDEN}}
        data-test-dovetail-webhook-log-status
      >{{this.announcement}}</p>
    </section>
  </template>
}
