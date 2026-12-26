import Component from '@glimmer/component'
import type { TOC } from '@ember/component/template-only'
import { on } from '@ember/modifier'
import { Alert, Button } from '@ember-joinery/ember'
import type { LiveLock } from '../../locks.ts'
import { translate, type Translate } from '../../i18n.ts'
import { messages } from '../../messages.ts'

export interface RecordLockSignature {
  Element: HTMLElement
  Args: {
    /** The lock of the record: `dovetail.recordLock(this, { type, id })`. */
    lock: LiveLock
    /**
     * Shows a "Take over" button when another user has the lock. The server decides if the user
     * can take the lock (`canTakeOver`). The default is false.
     */
    canTakeOver?: boolean
  }
}

const isState = (lock: LiveLock, state: LiveLock['state']): boolean => lock.state === state

/** The action that the state of the lock allows. */
const LockButton: TOC<{ Args: { view: RecordLock; lock: LiveLock } }> = <template>
  {{#if (isState @lock 'free')}}
    <Button
      @size='sm'
      type='button'
      disabled={{@lock.pending}}
      data-test-dovetail-lock-edit
      {{on 'click' (@view.run @lock.acquire)}}
    >{{@view.t messages.lockEdit}}</Button>
  {{else if (isState @lock 'mine')}}
    <Button
      @size='sm'
      @variant='outline'
      type='button'
      disabled={{@lock.pending}}
      data-test-dovetail-lock-done
      {{on 'click' (@view.run @lock.release)}}
    >{{@view.t messages.lockDone}}</Button>
  {{else if @view.showTakeOver}}
    <Button
      @size='sm'
      @variant='outline'
      type='button'
      disabled={{@lock.pending}}
      data-test-dovetail-lock-take-over
      {{on 'click' (@view.run @lock.takeOver)}}
    >{{@view.t messages.lockTakeOver}}</Button>
  {{/if}}
</template>

/**
 * The lock of a record: who edits the record, with a button to start the edit ("Edit"), to end
 * it ("Done") or to take the lock from its holder ("Take over"). Use `lock.isMine` to enable
 * the form. Its `data-state` is `free`, `mine` or `theirs`.
 */
export default class RecordLock extends Component<RecordLockSignature> {
  t: Translate = (message, values) => translate(this, message, values)

  get text(): string {
    const { lock } = this.args
    if (lock.state === 'free') return this.t(messages.lockFree)
    if (lock.state === 'mine') return this.t(messages.lockMine)
    const name = lock.holderName
    return name ? this.t(messages.lockTheirs, { name }) : this.t(messages.lockTheirsNoName)
  }

  /** The news that another user took the lock, while that user has it. */
  get lost(): string | null {
    const { lock } = this.args
    if (lock.lostTo === null || lock.state !== 'theirs') return null
    return lock.lostTo
      ? this.t(messages.lockLost, { name: lock.lostTo })
      : this.t(messages.lockLostNoName)
  }

  get error(): string | null {
    const { error } = this.args.lock
    return error === null ? null : this.t(messages.lockError, { error })
  }

  get showTakeOver(): boolean {
    return this.args.lock.state === 'theirs' && this.args.canTakeOver === true
  }

  run = (action: () => Promise<unknown>) => () => void action()

  <template>
    <Alert
      role='status'
      aria-label={{this.t messages.lockLabel}}
      data-test-dovetail-record-lock
      data-state={{@lock.state}}
      data-pending={{if @lock.pending 'true'}}
      ...attributes
      as |a|
    >
      <a.Title data-test-dovetail-lock-text>{{this.text}}</a.Title>
      {{#if this.lost}}
        <a.Description data-test-dovetail-lock-lost>{{this.lost}}</a.Description>
      {{/if}}
      {{#if this.error}}
        <a.Description
          style='color:var(--destructive)'
          data-test-dovetail-lock-error
        >{{this.error}}</a.Description>
      {{/if}}
      <a.Action>
        <LockButton @view={{this}} @lock={{@lock}} />
      </a.Action>
    </Alert>
  </template>
}
