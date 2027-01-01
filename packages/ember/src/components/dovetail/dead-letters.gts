import Component from '@glimmer/component'
import { service } from '@ember/service'
import { fn } from '@ember/helper'
import { on } from '@ember/modifier'
import { Button, Item, ItemGroup } from '@ember-joinery/ember'
import type { DeadLetter } from '@dovetail-ts/core'
import type DovetailService from '../../services/dovetail.ts'
import { describeError, describeWrite } from '../../people.ts'
import { VISUALLY_HIDDEN } from '../../-private/visually-hidden.ts'
import EmptyNotice from '../../-private/empty-notice.gts'
import { translate, type Translate } from '../../i18n.ts'
import { messages } from '../../messages.ts'

export interface DeadLettersSignature {
  Args: {
    /** The refused writes. The default is the dead letters of the `dovetail` service. */
    deadLetters?: readonly DeadLetter[]
    /** Called with the id of a write on Retry. The default is `dovetail.retry(id)`. */
    onRetry?: (id: string) => unknown
    /** Called with the id of a write on Discard. The default is `dovetail.discard(id)`. */
    onDiscard?: (id: string) => unknown
  }
  Element: HTMLElement
}

/**
 * The writes that the server refused, each with the reason, a Retry button and a Discard
 * button. A discard rolls the change back. A hidden live region says the count.
 */
export default class DeadLetters extends Component<DeadLettersSignature> {
  @service('dovetail') declare dovetail: DovetailService

  get letters(): readonly DeadLetter[] {
    return this.args.deadLetters ?? this.dovetail.deadLetters
  }

  t: Translate = (message, values) => translate(this, message, values)

  get summary(): string {
    const count = this.letters.length
    return count === 0 ? '' : this.t(messages.deadLettersSummary, { count })
  }

  retry = (id: string) => void (this.args.onRetry ?? (i => this.dovetail.retry(i)))(id)

  discard = (id: string) => void (this.args.onDiscard ?? (i => this.dovetail.discard(i)))(id)

  <template>
    <section
      aria-label={{this.t messages.deadLettersLabel}}
      data-test-dovetail-dead-letters
      data-state={{if this.letters.length 'failed' 'empty'}}
      ...attributes
    >
      <p
        role='status'
        style={{VISUALLY_HIDDEN}}
        data-test-dovetail-dead-letters-summary
      >{{this.summary}}</p>
      {{#if this.letters.length}}
        <ItemGroup role='list'>
          {{#each this.letters key='id' as |letter|}}
            <Item role='listitem' @variant='outline' @size='sm' as |i|>
              <i.Content>
                <i.Title data-test-dovetail-dead-letter-title>{{describeWrite
                    letter.op
                    this.t
                  }}</i.Title>
                <i.Description data-test-dovetail-dead-letter-reason>
                  {{describeError letter.status letter.errors this.t}}
                </i.Description>
              </i.Content>
              <i.Actions>
                <Button
                  @variant='outline'
                  @size='sm'
                  type='button'
                  data-test-dovetail-retry
                  {{on 'click' (fn this.retry letter.id)}}
                >{{this.t messages.deadLettersRetry}}</Button>
                <Button
                  @variant='ghost'
                  @size='sm'
                  type='button'
                  data-test-dovetail-discard
                  {{on 'click' (fn this.discard letter.id)}}
                >{{this.t messages.deadLettersDiscard}}</Button>
              </i.Actions>
            </Item>
          {{/each}}
        </ItemGroup>
      {{else}}
        <EmptyNotice
          @title={{this.t messages.deadLettersEmptyTitle}}
          @description={{this.t messages.deadLettersEmptyDescription}}
        />
      {{/if}}
    </section>
  </template>
}
