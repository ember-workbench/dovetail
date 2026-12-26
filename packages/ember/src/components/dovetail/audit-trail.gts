import Component from '@glimmer/component'
import type { TOC } from '@ember/component/template-only'
import { tracked } from '@glimmer/tracking'
import { on } from '@ember/modifier'
import { Button, Item, ItemGroup } from '@ember-joinery/ember'
import type { AuditResource, ResourceIdentifier } from '@dovetail-ts/protocol'
import { auditChanges, auditValue } from '../../audit.ts'
import type { AuditFieldChange } from '../../audit.ts'
import EmptyNotice from '../../-private/empty-notice.gts'
import { browserTime } from '../../-private/browser-time.ts'
import { translate, type Translate } from '../../i18n.ts'
import { messages } from '../../messages.ts'

export interface AuditTrailSignature {
  Element: HTMLElement
  Args: {
    /** The events, as `LiveAudit.events` gives them (`dovetail.audit(this, rooms)`). */
    events: readonly AuditResource[]
    /** The name of an actor. The default is the id. */
    actorName?: (actor: ResourceIdentifier) => string
    /** The name of a record. The default is the type and the id, as "note 1". */
    targetName?: (target: ResourceIdentifier) => string
    /** The label of a field. The default is the name of the field. */
    fieldLabel?: (field: string, event: AuditResource) => string
    /** The text of a time. The default is the date and time in the locale of the browser. */
    formatTime?: (iso: string) => string
    /** The ids of the events that do not match their hash, as `LiveAudit.broken`. */
    broken?: readonly string[]
    /** True when older events exist. */
    hasMore?: boolean
    /** Loads older events, on "Load older". Give the page to `LiveAudit.add`. */
    onLoadOlder?: () => Promise<void> | void
  }
}

/** The value of each changed field, before and after. */
const AuditChanges: TOC<{ Args: { view: AuditTrail; event: AuditResource } }> = <template>
  {{#let (@view.changes @event) as |changes|}}
    {{#if changes.length}}
      <ul
        style='margin:0.25rem 0 0;padding:0;list-style:none;font-size:0.8125rem;overflow-wrap:anywhere'
      >
        {{#each changes key='field' as |change|}}
          <li data-test-dovetail-audit-change>{{@view.change @event change}}</li>
        {{/each}}
      </ul>
    {{/if}}
  {{/let}}
</template>

/** One event of the trail. */
const AuditEvent: TOC<{ Args: { view: AuditTrail; event: AuditResource } }> = <template>
  <Item
    @as='li'
    @size='sm'
    data-test-dovetail-audit-event
    data-state={{if (@view.isBroken @event) 'broken' 'ok'}}
    as |i|
  >
    <i.Content>
      <i.Title data-test-dovetail-audit-title>{{@view.title @event}}</i.Title>
      <i.Description>
        <time datetime={{@event.attributes.at}} data-test-dovetail-audit-time>{{@view.time
            @event.attributes.at
          }}</time>
        {{#if @event.attributes.summary}}
          <span data-test-dovetail-audit-summary> · {{@event.attributes.summary}}</span>
        {{/if}}
      </i.Description>
      <AuditChanges @view={{@view}} @event={{@event}} />
      {{#if (@view.isBroken @event)}}
        <p
          role='alert'
          style='margin:0.25rem 0 0;font-size:0.8125rem;color:var(--destructive)'
          data-test-dovetail-audit-broken
        >{{@view.t messages.auditBroken}}</p>
      {{/if}}
    </i.Content>
  </Item>
</template>

/**
 * The audit trail of a record: who did what, and when, with the value of each changed field
 * before and after, the newest event first. Its `data-state` is `empty`, `loading` or `ready`.
 */
export default class AuditTrail extends Component<AuditTrailSignature> {
  @tracked loading = false

  t: Translate = (message, values) => translate(this, message, values)

  get state(): string {
    if (this.loading) return 'loading'
    return this.args.events.length ? 'ready' : 'empty'
  }

  title = (event: AuditResource): string => {
    const actor = event.relationships.actor.data
    const target = event.relationships.target.data
    return this.t(messages.auditTitle, {
      actor: actor ? (this.args.actorName?.(actor) ?? actor.id) : this.t(messages.auditSystem),
      action: event.attributes.action,
      target: this.args.targetName?.(target) ?? `${target.type} ${target.id}`,
    })
  }

  time = (iso: string): string => (this.args.formatTime ?? browserTime)(iso)

  changes = (event: AuditResource): AuditFieldChange[] => auditChanges(event)

  change = (event: AuditResource, change: AuditFieldChange): string => {
    const empty = this.t(messages.auditNoValue)
    return this.t(messages.auditChange, {
      field: this.args.fieldLabel?.(change.field, event) ?? change.field,
      before: auditValue(change.before, empty),
      after: auditValue(change.after, empty),
    })
  }

  isBroken = (event: AuditResource): boolean => this.args.broken?.includes(event.id) ?? false

  loadOlder = async (): Promise<void> => {
    if (this.loading || !this.args.hasMore || !this.args.onLoadOlder) return
    this.loading = true
    try {
      await this.args.onLoadOlder()
    } finally {
      this.loading = false
    }
  }

  <template>
    <section
      aria-label={{this.t messages.auditLabel}}
      aria-busy={{if this.loading 'true'}}
      data-test-dovetail-audit-trail
      data-state={{this.state}}
      style='display:flex;flex-direction:column;gap:0.5rem;color:var(--foreground)'
      ...attributes
    >
      {{#if @events.length}}
        <ItemGroup @as='ol' style='list-style:none;padding:0;margin:0'>
          {{#each @events key='id' as |event|}}
            <AuditEvent @view={{this}} @event={{event}} />
          {{/each}}
        </ItemGroup>
      {{else}}
        <EmptyNotice
          @title={{this.t messages.auditEmptyTitle}}
          @description={{this.t messages.auditEmptyDescription}}
          data-test-dovetail-audit-empty
        />
      {{/if}}
      {{#if @hasMore}}
        <Button
          @variant='outline'
          @size='sm'
          type='button'
          disabled={{this.loading}}
          style='align-self:flex-start'
          data-test-dovetail-audit-load-older
          {{on 'click' this.loadOlder}}
        >{{this.t messages.auditLoadOlder}}</Button>
      {{/if}}
    </section>
  </template>
}
