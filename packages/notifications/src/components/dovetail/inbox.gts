import Component from '@glimmer/component'
import type { TOC } from '@ember/component/template-only'
import { tracked } from '@glimmer/tracking'
import { on } from '@ember/modifier'
import { fn } from '@ember/helper'
import { Alert, Badge, Button, Empty, Item, ItemGroup, Tabs } from '@ember-joinery/ember'
import type { NotificationInbox, NotificationItem } from '../../inbox.ts'
import { formatTime } from '../../format.ts'
import { translate, type Translate } from '../../i18n.ts'
import { messages } from '../../messages.ts'

/** The tabs of the inbox. */
export type InboxTab = 'unread' | 'all'

export interface InboxSignature {
  Element: HTMLElement
  Args: {
    inbox: NotificationInbox
    /** The first tab. The default is `unread`. */
    tab?: InboxTab
  }
}

/** One notification row of the inbox. `@view` is the inbox component. */
const Row: TOC<{ Args: { view: Inbox; item: NotificationItem } }> = <template>
  <Item
    @as='li'
    @size='sm'
    @variant={{if @item.read 'default' 'muted'}}
    data-test-dovetail-notification
    data-state={{if @item.read 'read' 'unread'}}
    as |i|
  >
    <i.Content>
      <i.Title data-test-dovetail-notification-text>
        {{@view.inbox.describe @item}}
      </i.Title>
      <i.Description>
        {{#unless @item.read}}<span
            style='position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0'
          >{{@view.t messages.inboxUnreadItem}} </span>{{/unless}}
        <time datetime={{@item.createdAt}}>{{formatTime @item.createdAt}}</time>
      </i.Description>
    </i.Content>
    <i.Actions>
      {{#unless @item.read}}
        <Button
          @size='xs'
          @variant='ghost'
          type='button'
          aria-label={{@view.markReadLabel @item}}
          data-test-dovetail-mark-read
          {{on 'click' (fn @view.markRead @item)}}
        >{{@view.t messages.inboxMarkRead}}</Button>
      {{/unless}}
      <Button
        @size='xs'
        @variant='ghost'
        type='button'
        aria-label={{@view.archiveLabel @item}}
        data-test-dovetail-archive
        {{on 'click' (fn @view.archive @item)}}
      >{{@view.t messages.inboxArchive}}</Button>
    </i.Actions>
  </Item>
</template>

/** The error of the last request, with a button that sends it again. */
const LoadError: TOC<{ Args: { view: Inbox } }> = <template>
  {{#if @view.inbox.error}}
    <Alert data-test-dovetail-inbox-error as |a|>
      <a.Title>{{@view.t messages.inboxError}}</a.Title>
      <a.Description>{{@view.inbox.error}}</a.Description>
      <a.Action>
        <Button
          @size='xs'
          @variant='outline'
          type='button'
          data-test-dovetail-retry
          {{on 'click' @view.retry}}
        >{{@view.t messages.inboxRetry}}</Button>
      </a.Action>
    </Alert>
  {{/if}}
</template>

/** The notifications of the open tab, or the empty state. */
const Notifications: TOC<{ Args: { view: Inbox } }> = <template>
  {{#if @view.items.length}}
    <ItemGroup
      @as='ul'
      aria-label={{@view.t messages.inboxListLabel}}
      style='list-style:none;padding:0;margin:0'
    >
      {{#each @view.items key='id' as |item|}}
        <Row @view={{@view}} @item={{item}} />
      {{/each}}
    </ItemGroup>
  {{else if @view.inbox.loaded}}
    <Empty data-test-dovetail-inbox-empty as |e|>
      <e.Header>
        <e.Title>{{@view.emptyText}}</e.Title>
      </e.Header>
    </Empty>
  {{/if}}
</template>

/**
 * The inbox panel: the Unread and All tabs, mark read, mark all read, archive, load more, and
 * the empty and error states. Its `data-state` is `loading`, `error`, `empty` or `ready`.
 */
export default class Inbox extends Component<InboxSignature> {
  @tracked tab: InboxTab = this.args.tab ?? 'unread'

  get inbox(): NotificationInbox {
    return this.args.inbox
  }

  t: Translate = (message, values) => translate(this, message, values)

  get items(): NotificationItem[] {
    return this.tab === 'unread' ? this.inbox.unreadItems : this.inbox.items
  }

  get state(): string {
    if (this.inbox.state === 'error') return 'error'
    if (!this.inbox.loaded) return 'loading'
    return this.items.length ? 'ready' : 'empty'
  }

  get busy(): boolean {
    return this.inbox.state === 'loading'
  }

  get emptyText(): string {
    return this.t(this.tab === 'unread' ? messages.inboxCaughtUp : messages.inboxEmpty)
  }

  get status(): string {
    return this.inbox.unread
      ? this.t(messages.inboxUnreadStatus, { count: this.inbox.unread })
      : this.t(messages.inboxNoUnread)
  }

  markReadLabel = (item: NotificationItem): string =>
    this.t(messages.inboxMarkReadLabel, { text: this.inbox.describe(item) })

  archiveLabel = (item: NotificationItem): string =>
    this.t(messages.inboxArchiveLabel, { text: this.inbox.describe(item) })

  select = (value: string): void => {
    this.tab = value === 'all' ? 'all' : 'unread'
  }

  markRead = (item: NotificationItem, event: Event): void => {
    if (this.tab === 'unread') this.#keepFocus(event)
    else this.#focusLastAction(event)
    void this.inbox.markRead(item.id)
  }

  archive = (item: NotificationItem, event: Event): void => {
    this.#keepFocus(event)
    void this.inbox.archive(item.id)
  }
  markAllRead = (): void => void this.inbox.markAllRead()
  loadMore = (): void => void this.inbox.loadMore()
  retry = (): void => void this.inbox.retry()

  /**
   * The row of the pressed button goes from the list. The focus goes first to the first button
   * of the next row, or of the row before, or to the selected tab. Those stay in the page.
   */
  #keepFocus(event: Event): void {
    const row = (event.currentTarget as HTMLElement).closest('li')
    const section = row?.closest('section')
    if (!row || !section) return
    const next = row.nextElementSibling ?? row.previousElementSibling
    const target =
      next?.querySelector('button') ?? section.querySelector('[role="tab"][aria-selected="true"]')
    if (target instanceof HTMLElement) target.focus()
  }

  /** The row stays, but its "Mark as read" button goes: the focus goes to the last button. */
  #focusLastAction(event: Event): void {
    const row = (event.currentTarget as HTMLElement).closest('li')
    row?.querySelector<HTMLElement>('button:last-of-type')?.focus()
  }

  <template>
    <section
      aria-label={{this.t messages.inboxLabel}}
      aria-busy={{if this.busy 'true'}}
      data-test-dovetail-inbox
      data-state={{this.state}}
      style='display:flex;flex-direction:column;gap:0.75rem;color:var(--foreground)'
      ...attributes
    >
      <header style='display:flex;align-items:center;justify-content:space-between;gap:0.5rem'>
        <h2 style='margin:0;font-size:1rem;font-weight:600'>{{this.t messages.inboxTitle}}</h2>
        <Button
          @variant='ghost'
          @size='sm'
          type='button'
          disabled={{if this.inbox.unread false true}}
          data-test-dovetail-mark-all-read
          {{on 'click' this.markAllRead}}
        >{{this.t messages.inboxMarkAllRead}}</Button>
      </header>
      <span
        role='status'
        style='position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0'
      >{{this.status}}</span>

      <LoadError @view={{this}} />

      <Tabs @value={{this.tab}} @onValueChange={{this.select}} as |t|>
        <t.List>
          <t.Trigger @value='unread' data-test-dovetail-inbox-tab-unread>
            {{this.t messages.inboxUnreadTab}}
            {{#if this.inbox.unread}}
              <Badge @variant='secondary'>{{this.inbox.unread}}</Badge>
            {{/if}}
          </t.Trigger>
          <t.Trigger @value='all' data-test-dovetail-inbox-tab-all>{{this.t
              messages.inboxAllTab
            }}</t.Trigger>
        </t.List>
        <t.Content @value={{this.tab}}>
          <Notifications @view={{this}} />
          {{#if this.inbox.hasMore}}
            <Button
              @variant='outline'
              @size='sm'
              type='button'
              disabled={{this.busy}}
              data-test-dovetail-load-more
              {{on 'click' this.loadMore}}
            >{{this.t messages.inboxLoadMore}}</Button>
          {{/if}}
        </t.Content>
      </Tabs>
    </section>
  </template>
}
