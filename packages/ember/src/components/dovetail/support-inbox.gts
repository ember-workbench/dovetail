import Component from '@glimmer/component'
import { fn } from '@ember/helper'
import { on } from '@ember/modifier'
import { htmlSafe } from '@ember/template'
import { Badge, Empty } from '@ember-joinery/ember'
import type { SupportConversationResource } from '@dovetail-ts/protocol'
import SupportChat from './support-chat.gts'
import type { LiveSupportInbox } from '../../support.ts'
import { VISUALLY_HIDDEN } from '../../-private/visually-hidden.ts'
import { translate, type Translate } from '../../i18n.ts'
import { messages } from '../../messages.ts'

export interface SupportInboxSignature {
  Element: HTMLElement
  Args: {
    /** The conversations of each customer: `dovetail.supportInbox(this)`. */
    inbox: LiveSupportInbox
    /** The text of a time. The default is the date and time in the locale of the browser. */
    formatTime?: (iso: string) => string
    /** The text of a time in the open conversation. Default: the time of day. */
    formatMessageTime?: (iso: string) => string
  }
}

const browserTime = (iso: string): string =>
  new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(iso),
  )

const ITEM =
  'display:grid;gap:0.125rem;width:100%;padding:0.625rem 0.75rem;border:0;border-radius:0.5rem;font:inherit;color:inherit;text-align:start;cursor:pointer'
const PLAIN = htmlSafe(`${ITEM};background:transparent`)
// The muted text has too little contrast on the accent color, so the current item changes it.
const CURRENT = htmlSafe(
  `${ITEM};background:var(--accent);--dovetail-support-secondary:var(--accent-foreground)`,
)

/**
 * The support inbox of an agent: the conversations of each customer, the one with the newest
 * message first, and the conversation that the agent opened. On a narrow screen the list is
 * above the conversation. Its `data-state` is `empty` or `ready`.
 */
export default class SupportInbox extends Component<SupportInboxSignature> {
  t: Translate = (message, values) => translate(this, message, values)

  time = (iso: string | null): string => (iso ? (this.args.formatTime ?? browserTime)(iso) : '')

  name = (conversation: SupportConversationResource): string =>
    conversation.attributes.customerName ?? this.t(messages.supportUnknownAuthor)

  assignee = (conversation: SupportConversationResource): string =>
    this.t(messages.supportAssignee, { name: conversation.attributes.assigneeName ?? '' })

  isCurrent = (conversation: SupportConversationResource): boolean =>
    this.args.inbox.selectedId === conversation.id

  current = (conversation: SupportConversationResource): 'true' | 'false' =>
    this.isCurrent(conversation) ? 'true' : 'false'

  style = (conversation: SupportConversationResource) =>
    this.isCurrent(conversation) ? CURRENT : PLAIN

  isClosed = (conversation: SupportConversationResource): boolean =>
    conversation.attributes.state === 'closed'

  /** An open conversation where the customer wrote the last message, and all of it is read. */
  isWaiting = (conversation: SupportConversationResource): boolean =>
    conversation.attributes.waitingOn === 'agent' && conversation.attributes.agentUnread === 0

  unreadLabel = (conversation: SupportConversationResource): string =>
    this.t(messages.supportInboxUnread, { count: conversation.attributes.agentUnread })

  /** The agent opens the conversation, so the agent read it: its count goes. */
  select = (conversation: SupportConversationResource): void => {
    void this.args.inbox.select(conversation.id).read()
  }

  <template>
    <section
      aria-label={{this.t messages.supportInboxLabel}}
      data-test-dovetail-support-inbox
      data-state={{if @inbox.conversations.length 'ready' 'empty'}}
      style='display:flex;flex-wrap:wrap;gap:1rem;align-items:stretch;color:var(--foreground)'
      ...attributes
    >
      {{#if @inbox.conversations.length}}
        <ul
          style='display:grid;align-content:start;gap:0.25rem;flex:1 1 16rem;max-width:24rem;margin:0;padding:0;list-style:none'
        >
          {{#each @inbox.conversations key='id' as |conversation|}}
            <li>
              <button
                type='button'
                aria-current={{this.current conversation}}
                style={{this.style conversation}}
                data-test-dovetail-support-inbox-item
                data-state={{conversation.attributes.state}}
                {{on 'click' (fn this.select conversation)}}
              >
                <span
                  style='display:flex;align-items:center;justify-content:space-between;gap:0.5rem'
                >
                  <span
                    style='font-size:0.875rem;font-weight:600'
                    data-test-dovetail-support-inbox-name
                  >{{this.name conversation}}</span>
                  <span style='display:inline-flex;align-items:center;gap:0.375rem'>
                    {{#if conversation.attributes.agentUnread}}
                      <Badge data-test-dovetail-support-inbox-unread>
                        <span aria-hidden='true'>{{conversation.attributes.agentUnread}}</span>
                        <span style={{VISUALLY_HIDDEN}}>{{this.unreadLabel conversation}}</span>
                      </Badge>
                    {{/if}}
                    {{#if (this.isWaiting conversation)}}
                      <Badge @variant='secondary' data-test-dovetail-support-inbox-waiting>{{this.t
                          messages.supportInboxWaiting
                        }}</Badge>
                    {{/if}}
                    {{#if (this.isClosed conversation)}}
                      <Badge @variant='outline' data-test-dovetail-support-inbox-closed>{{this.t
                          messages.supportClosed
                        }}</Badge>
                    {{/if}}
                  </span>
                </span>
                {{#if conversation.attributes.subject}}
                  <span
                    style='font-size:0.8125rem'
                    data-test-dovetail-support-inbox-subject
                  >{{conversation.attributes.subject}}</span>
                {{/if}}
                <span
                  style='font-size:0.8125rem;color:var(--dovetail-support-secondary,var(--muted-foreground));overflow:hidden;text-overflow:ellipsis;white-space:nowrap'
                  data-test-dovetail-support-inbox-excerpt
                >{{conversation.attributes.lastMessage}}</span>
                <span
                  style='font-size:0.75rem;color:var(--dovetail-support-secondary,var(--muted-foreground))'
                >
                  <time
                    datetime={{conversation.attributes.lastMessageAt}}
                    data-test-dovetail-support-inbox-time
                  >{{this.time conversation.attributes.lastMessageAt}}</time>
                  {{#if conversation.attributes.assigneeName}}
                    ·
                    <span data-test-dovetail-support-inbox-assignee>{{this.assignee
                        conversation
                      }}</span>
                  {{/if}}
                </span>
              </button>
            </li>
          {{/each}}
        </ul>
        <div style='display:flex;flex-direction:column;flex:2 1 20rem;min-width:0'>
          {{#if @inbox.selected}}
            <SupportChat
              @chat={{@inbox.selected}}
              @formatTime={{@formatMessageTime}}
              style='flex:1'
            />
          {{else}}
            <p
              style='margin:0;padding:2rem 1rem;border:1px dashed var(--border);border-radius:0.75rem;font-size:0.875rem;color:var(--muted-foreground);text-align:center'
              data-test-dovetail-support-inbox-choose
            >{{this.t messages.supportInboxChoose}}</p>
          {{/if}}
        </div>
      {{else}}
        <Empty style='flex:1' data-test-dovetail-support-inbox-empty as |e|>
          <e.Header>
            <e.Title>{{this.t messages.supportInboxEmptyTitle}}</e.Title>
            <e.Description>{{this.t messages.supportInboxEmptyDescription}}</e.Description>
          </e.Header>
        </Empty>
      {{/if}}
    </section>
  </template>
}
