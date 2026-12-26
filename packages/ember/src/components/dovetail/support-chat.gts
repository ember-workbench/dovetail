import Component from '@glimmer/component'
import type { TOC } from '@ember/component/template-only'
import { tracked } from '@glimmer/tracking'
import { on } from '@ember/modifier'
import { htmlSafe } from '@ember/template'
import { Badge, Button, Textarea } from '@ember-joinery/ember'
import type { SupportMessageResource } from '@dovetail-ts/protocol'
import type { LiveSupport } from '../../support.ts'
import EmptyNotice from '../../-private/empty-notice.gts'
import { translate, type Translate } from '../../i18n.ts'
import { messages } from '../../messages.ts'

export interface SupportChatSignature {
  Element: HTMLElement
  Args: {
    /**
     * The conversation: `dovetail.support(this)` for a customer, or `inbox.selected` of
     * `dovetail.supportInbox(this)` for an agent.
     */
    chat: LiveSupport
    /** The title above the messages. Default: the subject of the conversation, or "Support". */
    title?: string
    /** The text of a time. The default is the time of day in the locale of the browser. */
    formatTime?: (iso: string) => string
  }
}

const browserTime = (iso: string): string =>
  new Intl.DateTimeFormat(undefined, { timeStyle: 'short' }).format(new Date(iso))

const EVENTS = {
  closed: messages.supportEventClosed,
  reopened: messages.supportEventReopened,
  assigned: messages.supportEventAssigned,
}

const ROW = 'display:flex;flex-direction:column;gap:0.125rem;max-width:85%'
const BUBBLE =
  'padding:0.5rem 0.75rem;border-radius:1rem;font-size:0.875rem;white-space:pre-wrap;overflow-wrap:anywhere'
/** The message of the local user is at the end of the line, in the primary color. */
const MINE = {
  row: htmlSafe(`${ROW};align-self:flex-end;align-items:flex-end`),
  bubble: htmlSafe(`${BUBBLE};background:var(--primary);color:var(--primary-foreground)`),
}
const THEIRS = {
  row: htmlSafe(`${ROW};align-self:flex-start;align-items:flex-start`),
  bubble: htmlSafe(`${BUBBLE};background:var(--muted);color:var(--foreground)`),
}

/** The actions of the side of the user. */
const ChatButtons: TOC<{ Args: { view: SupportChat } }> = <template>
  <div style='display:flex;flex-wrap:wrap;gap:0.25rem'>
    {{#if @view.isOpen}}
      {{#if @view.isAgent}}
        {{#if @view.isAssigned}}
          <Button
            @variant='ghost'
            @size='sm'
            type='button'
            disabled={{@view.args.chat.pending}}
            data-test-dovetail-support-unassign
            {{on 'click' @view.unassign}}
          >{{@view.t messages.supportUnassign}}</Button>
        {{else}}
          <Button
            @variant='outline'
            @size='sm'
            type='button'
            disabled={{@view.args.chat.pending}}
            data-test-dovetail-support-assign
            {{on 'click' @view.assign}}
          >{{@view.t messages.supportAssign}}</Button>
        {{/if}}
      {{/if}}
      <Button
        @variant='ghost'
        @size='sm'
        type='button'
        disabled={{@view.args.chat.pending}}
        data-test-dovetail-support-close
        {{on 'click' @view.close}}
      >{{@view.t messages.supportClose}}</Button>
    {{/if}}
    {{#if @view.canReopen}}
      <Button
        @variant='outline'
        @size='sm'
        type='button'
        disabled={{@view.args.chat.pending}}
        data-test-dovetail-support-reopen
        {{on 'click' @view.reopen}}
      >{{@view.t messages.supportReopen}}</Button>
    {{/if}}
  </div>
</template>

/** The title, the agent of the conversation, and the actions. */
const ChatHeader: TOC<{ Args: { view: SupportChat } }> = <template>
  <header
    style='display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:0.5rem;padding:0.75rem 1rem;border-bottom:1px solid var(--border)'
  >
    <div style='display:grid;gap:0.125rem;min-width:0'>
      <span style='display:flex;align-items:center;gap:0.5rem'>
        <span
          style='font-size:0.9375rem;font-weight:600;overflow-wrap:anywhere'
          data-test-dovetail-support-title
        >{{@view.title}}</span>
        {{#if @view.isClosed}}
          <Badge @variant='outline' data-test-dovetail-support-closed>{{@view.t
              messages.supportClosed
            }}</Badge>
        {{/if}}
      </span>
      {{#if @view.assignee}}
        <span
          style='font-size:0.8125rem;color:var(--muted-foreground)'
          data-test-dovetail-support-assignee
        >{{@view.assignee}}</span>
      {{/if}}
    </div>
    <ChatButtons @view={{@view}} />
  </header>
</template>

/** A message of a person, or the text of an event. */
const ChatMessage: TOC<{ Args: { view: SupportChat; message: SupportMessageResource } }> =
  <template>
    {{#if (@view.isSystem @message)}}
      <li
        style='align-self:center;font-size:0.75rem;color:var(--muted-foreground);text-align:center'
        data-test-dovetail-support-message
        data-state='system'
        data-mine='false'
      >
        <span data-test-dovetail-support-message-body>{{@view.eventText @message}}</span>
        <time
          datetime={{@message.attributes.createdAt}}
          data-test-dovetail-support-message-time
        >{{@view.time @message.attributes.createdAt}}</time>
      </li>
    {{else}}
      {{#let (@view.side @message) as |side|}}
        <li
          style={{side.row}}
          data-test-dovetail-support-message
          data-state={{@message.attributes.role}}
          data-mine={{@view.mine @message}}
        >
          <span style='font-size:0.75rem;color:var(--muted-foreground)'>
            <span data-test-dovetail-support-message-author>{{@view.author @message}}</span>
            <time
              datetime={{@message.attributes.createdAt}}
              data-test-dovetail-support-message-time
            >{{@view.time @message.attributes.createdAt}}</time>
          </span>
          <span
            style={{side.bubble}}
            data-test-dovetail-support-message-body
          >{{@message.attributes.body}}</span>
        </li>
      {{/let}}
    {{/if}}
  </template>

/**
 * One support conversation: its messages, a field to write, and the actions of the side of the
 * user. A customer writes and closes. An agent also takes the conversation and opens it again.
 * Its `data-state` is `empty` (the customer has no conversation), `open` or `closed`. The
 * messages are a log, so a screen reader says each new one.
 */
export default class SupportChat extends Component<SupportChatSignature> {
  @tracked draft = ''

  t: Translate = (message, values) => translate(this, message, values)

  get state(): string {
    return this.args.chat.conversation?.attributes.state ?? 'empty'
  }

  get isOpen(): boolean {
    return this.state === 'open'
  }

  get isClosed(): boolean {
    return this.state === 'closed'
  }

  get isAgent(): boolean {
    return this.args.chat.role === 'agent'
  }

  get canReopen(): boolean {
    return this.isClosed && this.isAgent
  }

  get title(): string {
    return (
      this.args.title ??
      this.args.chat.conversation?.attributes.subject ??
      (this.isAgent ? this.args.chat.conversation?.attributes.customerName : null) ??
      this.t(messages.supportLabel)
    )
  }

  /** The agent that has the conversation, as "With Sam". Empty with no conversation. */
  get assignee(): string {
    const conversation = this.args.chat.conversation
    if (!conversation) return ''
    const name = conversation.attributes.assigneeName
    if (name) return this.t(messages.supportAssignee, { name })
    return conversation.relationships.assignee.data ? '' : this.t(messages.supportUnassigned)
  }

  get isAssigned(): boolean {
    return Boolean(this.args.chat.conversation?.relationships.assignee.data)
  }

  /** A customer writes at each time: a message after a closed conversation starts a new one. */
  get canWrite(): boolean {
    return this.isAgent ? this.isOpen : true
  }

  get fieldLabel(): string {
    return this.t(this.isClosed ? messages.supportNewFieldLabel : messages.supportFieldLabel)
  }

  get error(): string | null {
    const { error } = this.args.chat
    return error === null ? null : this.t(messages.supportError, { error })
  }

  get isBlank(): boolean {
    return this.draft.trim() === ''
  }

  author = (message: SupportMessageResource): string =>
    message.attributes.authorName ?? this.t(messages.supportUnknownAuthor)

  time = (iso: string): string => (this.args.formatTime ?? browserTime)(iso)

  isSystem = (message: SupportMessageResource): boolean => message.attributes.role === 'system'

  /** The text of an event, as "Sam closed the conversation". */
  eventText = (message: SupportMessageResource): string => {
    const event = message.attributes.event
    return event ? this.t(EVENTS[event], { name: this.author(message) }) : ''
  }

  side = (message: SupportMessageResource) => (this.args.chat.isMine(message) ? MINE : THEIRS)

  mine = (message: SupportMessageResource): string =>
    this.args.chat.isMine(message) ? 'true' : 'false'

  setDraft = (value: string): void => {
    this.draft = value
  }

  send = async (): Promise<void> => {
    if (this.isBlank || this.args.chat.pending) return
    if (await this.args.chat.send(this.draft)) this.draft = ''
  }

  submit = (event: Event): void => {
    event.preventDefault()
    void this.send()
  }

  /** Enter sends, and Shift+Enter makes a new line. */
  keydown = (event: KeyboardEvent): void => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
    event.preventDefault()
    void this.send()
  }

  /** The user looks at the conversation, so its count goes. */
  read = (): void => void this.args.chat.read()

  close = (): void => void this.args.chat.close()
  reopen = (): void => void this.args.chat.reopen()
  assign = (): void => void this.args.chat.assign()
  unassign = (): void => void this.args.chat.unassign()

  <template>
    <section
      aria-label={{this.title}}
      data-test-dovetail-support-chat
      data-state={{this.state}}
      data-role={{@chat.role}}
      style='display:flex;flex-direction:column;min-height:0;border:1px solid var(--border);border-radius:0.75rem;background:var(--background);color:var(--foreground);overflow:hidden'
      {{on 'focusin' this.read}}
      {{on 'click' this.read}}
      ...attributes
    >
      <ChatHeader @view={{this}} />
      {{#if @chat.messages.length}}
        <div
          role='log'
          aria-label={{this.t messages.supportMessagesLabel}}
          style='flex:1;min-height:6rem;overflow-y:auto'
          data-test-dovetail-support-messages
        ><ol
            style='display:flex;flex-direction:column;gap:0.75rem;margin:0;padding:1rem;list-style:none'
          >
            {{#each @chat.messages key='id' as |message|}}
              <ChatMessage @view={{this}} @message={{message}} />
            {{/each}}
          </ol></div>
      {{else}}
        <EmptyNotice
          @title={{this.t messages.supportEmptyTitle}}
          @description={{this.t messages.supportEmptyDescription}}
          style='flex:1'
          data-test-dovetail-support-empty
        />
      {{/if}}
      {{#if this.error}}
        <p
          role='alert'
          style='margin:0;padding:0 1rem 0.5rem;font-size:0.8125rem;color:var(--destructive)'
          data-test-dovetail-support-error
        >{{this.error}}</p>
      {{/if}}
      {{#if this.canWrite}}
        <form
          style='display:flex;align-items:flex-end;gap:0.5rem;padding:0.75rem 1rem;border-top:1px solid var(--border)'
          {{on 'submit' this.submit}}
        >
          <Textarea
            @value={{this.draft}}
            @onValueChange={{this.setDraft}}
            rows='1'
            aria-label={{this.fieldLabel}}
            placeholder={{this.fieldLabel}}
            style='flex:1;min-height:2.5rem'
            data-test-dovetail-support-field
            {{on 'keydown' this.keydown}}
          />
          <Button type='submit' disabled={{@chat.pending}} data-test-dovetail-support-send>{{this.t
              messages.supportSend
            }}</Button>
        </form>
      {{/if}}
    </section>
  </template>
}
