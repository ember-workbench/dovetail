import Component from '@glimmer/component'
import { htmlSafe } from '@ember/template'
import type { SafeString } from '@ember/template'
import type { PresenceUser } from '@dovetail-ts/core'
import type { PresenceSource } from '../../live.ts'
import { fieldPeople } from '../../locks.ts'
import { safeColor } from '../../people.ts'
import { VISUALLY_HIDDEN } from '../../-private/visually-hidden.ts'
import { translate } from '../../i18n.ts'
import { messages } from '../../messages.ts'

export interface FieldPresenceSignature {
  Args: {
    /** The presence of the room: `dovetail.presence(this, room)`, or any `PresenceSource`. */
    presence: PresenceSource
    /** The name of the field, as the `presenceField` modifier of the input has it. */
    field: string
  }
  Element: HTMLSpanElement
}

/**
 * The other users whose focus is in a form field: a dot in the color of each user, and the
 * name. Put it next to the label of the field. It is a live region, and it stays in the page
 * when it is empty, so each change is read. Its `data-state` is `empty` or `present`.
 */
export default class FieldPresence extends Component<FieldPresenceSignature> {
  get people(): PresenceUser[] {
    return fieldPeople(this.args.presence.state, this.args.field)
  }

  get label(): string {
    if (!this.people.length) return ''
    const names = this.people.map(person => person.name).join(', ')
    return translate(this, messages.fieldPresenceLabel, { names })
  }

  dot = (person: PresenceUser): SafeString =>
    htmlSafe(
      `display:inline-block;inline-size:0.5rem;block-size:0.5rem;border-radius:9999px;background:${safeColor(person.color)}`,
    )

  <template>
    <span
      role='status'
      data-test-dovetail-field-presence
      data-field={{@field}}
      data-state={{if this.people.length 'present' 'empty'}}
      style='display:inline-flex;flex-wrap:wrap;gap:0.5rem;font-size:0.75rem;color:var(--muted-foreground)'
      ...attributes
    >
      <span style={{VISUALLY_HIDDEN}} data-test-dovetail-field-presence-label>{{this.label}}</span>
      {{#each this.people key='id' as |person|}}
        <span
          aria-hidden='true'
          data-test-dovetail-field-person
          style='display:inline-flex;align-items:center;gap:0.25rem'
        >
          <span style={{this.dot person}}></span>{{person.name}}
        </span>
      {{/each}}
    </span>
  </template>
}
