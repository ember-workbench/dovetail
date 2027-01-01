import Component from '@glimmer/component'
import type { TOC } from '@ember/component/template-only'
import { tracked } from '@glimmer/tracking'
import { on } from '@ember/modifier'
import { fn } from '@ember/helper'
import { htmlSafe } from '@ember/template'
import { Badge, Button, Textarea } from '@ember-joinery/ember'
import type { CommentResource } from '@dovetail-ts/protocol'
import { mentionsIn } from '../../comments.ts'
import type { CommentPerson, CommentThread, LiveComments } from '../../comments.ts'
import EmptyNotice from '../../-private/empty-notice.gts'
import { browserTime } from '../../-private/browser-time.ts'
import { translate, type Translate } from '../../i18n.ts'
import { messages } from '../../messages.ts'

export interface CommentsSignature {
  Element: HTMLElement
  Args: {
    /** The comments of the record: `dovetail.comments(this, { type, id })`. */
    comments: LiveComments
    /**
     * The people that a comment can mention. A body with `@Ana` then mentions Ana, and the
     * server notifies her.
     */
    people?: readonly CommentPerson[]
    /**
     * Shows "Delete" on the comments of other users too. The server decides if the user can
     * delete them (`canModerate`). The default is false.
     */
    canModerate?: boolean
    /** The text of a time. The default is the date and time in the locale of the browser. */
    formatTime?: (iso: string) => string
  }
}

interface Entry {
  comment: CommentResource
  reply: boolean
}

/** A reply is one step in from the first comment of its thread. */
const REPLY = htmlSafe('margin-inline-start:1.5rem')

/** The author and the time of a comment. */
const CommentMeta: TOC<{ Args: { view: Comments; comment: CommentResource } }> = <template>
  <div style='display:flex;flex-wrap:wrap;align-items:center;gap:0.5rem;font-size:0.8125rem'>
    <strong data-test-dovetail-comment-author>{{@view.author @comment}}</strong>
    <time
      datetime={{@comment.attributes.createdAt}}
      style='color:var(--muted-foreground)'
      data-test-dovetail-comment-time
    >{{@view.time @comment.attributes.createdAt}}</time>
    {{#if @comment.attributes.editedAt}}
      <span style='color:var(--muted-foreground)' data-test-dovetail-comment-edited>{{@view.t
          messages.commentEdited
        }}</span>
    {{/if}}
  </div>
</template>

/** The field to change a comment. */
const CommentEditForm: TOC<{ Args: { view: Comments; comment: CommentResource } }> = <template>
  <form
    aria-label={{@view.t messages.commentEditLabel}}
    style='display:flex;flex-direction:column;align-items:flex-start;gap:0.5rem;margin-top:0.25rem'
    {{on 'submit' (fn @view.submitEdit @comment)}}
  >
    <Textarea
      @value={{@view.editDraft}}
      @onValueChange={{@view.setEditDraft}}
      aria-label={{@view.t messages.commentEditLabel}}
      data-test-dovetail-comment-edit-field
    />
    <div style='display:flex;flex-wrap:wrap;align-items:center;gap:0.5rem'>
      <Button
        @size='sm'
        type='submit'
        disabled={{@view.args.comments.pending}}
        data-test-dovetail-comment-save
      >{{@view.t messages.commentSave}}</Button>
      <Button
        @size='sm'
        @variant='ghost'
        type='button'
        data-test-dovetail-comment-cancel
        {{on 'click' @view.stopEdit}}
      >{{@view.t messages.commentCancel}}</Button>
    </div>
  </form>
</template>

/** "Edit" and "Delete" of a comment. */
const CommentButtons: TOC<{ Args: { view: Comments; comment: CommentResource } }> = <template>
  <div style='display:flex;flex-wrap:wrap;align-items:center;gap:0.5rem'>
    {{#if (@view.canEdit @comment)}}
      <Button
        @size='sm'
        @variant='ghost'
        type='button'
        data-test-dovetail-comment-edit
        {{on 'click' (fn @view.startEdit @comment)}}
      >{{@view.t messages.commentEdit}}</Button>
    {{/if}}
    <Button
      @size='sm'
      @variant='ghost'
      type='button'
      disabled={{@view.args.comments.pending}}
      data-test-dovetail-comment-delete
      {{on 'click' (fn @view.remove @comment)}}
    >{{@view.t messages.commentDelete}}</Button>
  </div>
</template>

/** The text of a comment, or the field to change it. */
const CommentBody: TOC<{ Args: { view: Comments; comment: CommentResource } }> = <template>
  {{#if @comment.attributes.deletedAt}}
    <p
      style='margin:0.25rem 0 0;font-style:italic;color:var(--muted-foreground)'
      data-test-dovetail-comment-body
    >{{@view.t messages.commentDeleted}}</p>
  {{else if (@view.isEditing @comment)}}
    <CommentEditForm @view={{@view}} @comment={{@comment}} />
  {{else}}
    <p
      style='margin:0.25rem 0 0;white-space:pre-wrap;overflow-wrap:anywhere'
      data-test-dovetail-comment-body
    >{{@comment.attributes.body}}</p>
    {{#if (@view.canDelete @comment)}}
      <CommentButtons @view={{@view}} @comment={{@comment}} />
    {{/if}}
  {{/if}}
</template>

/** One comment of a thread. */
const CommentItem: TOC<{ Args: { view: Comments; entry: Entry } }> = <template>
  <li
    data-test-dovetail-comment
    data-comment-id={{@entry.comment.id}}
    data-state={{@view.stateOf @entry.comment}}
    data-mine={{if (@view.args.comments.isMine @entry.comment) 'true'}}
    data-mentions-me={{if (@view.args.comments.mentionsMe @entry.comment) 'true'}}
    style={{if @entry.reply REPLY}}
  >
    <CommentMeta @view={{@view}} @comment={{@entry.comment}} />
    <CommentBody @view={{@view}} @comment={{@entry.comment}} />
  </li>
</template>

/** "Reply" and "Resolve" of a thread. */
const ThreadButtons: TOC<{ Args: { view: Comments; thread: CommentThread } }> = <template>
  <div style='display:flex;flex-wrap:wrap;align-items:center;gap:0.5rem'>
    {{#if @thread.root.attributes.resolvedAt}}
      <Badge @variant='secondary' data-test-dovetail-comment-resolved>{{@view.t
          messages.commentResolved
        }}</Badge>
    {{/if}}
    <Button
      @size='sm'
      @variant='outline'
      type='button'
      aria-expanded={{if (@view.isReplying @thread) 'true' 'false'}}
      data-test-dovetail-comment-reply
      {{on 'click' (fn @view.startReply @thread)}}
    >{{@view.t messages.commentReply}}</Button>
    <Button
      @size='sm'
      @variant='outline'
      type='button'
      disabled={{@view.args.comments.pending}}
      data-test-dovetail-comment-resolve
      {{on 'click' (fn @view.toggleResolved @thread)}}
    >{{if
        @thread.root.attributes.resolvedAt
        (@view.t messages.commentReopen)
        (@view.t messages.commentResolve)
      }}</Button>
  </div>
</template>

/** The field to reply to a thread. */
const ReplyForm: TOC<{ Args: { view: Comments; thread: CommentThread } }> = <template>
  <form
    aria-label={{@view.t messages.commentReplyLabel}}
    style='display:flex;flex-direction:column;align-items:flex-start;gap:0.5rem'
    {{on 'submit' (fn @view.submitReply @thread)}}
  >
    <Textarea
      @value={{@view.replyDraft}}
      @onValueChange={{@view.setReplyDraft}}
      aria-label={{@view.t messages.commentReplyLabel}}
      data-test-dovetail-comment-reply-field
    />
    <Button
      @size='sm'
      type='submit'
      disabled={{@view.args.comments.pending}}
      data-test-dovetail-comment-reply-submit
    >{{@view.t messages.commentReply}}</Button>
  </form>
</template>

/** A first comment with its replies. */
const Thread: TOC<{ Args: { view: Comments; thread: CommentThread } }> = <template>
  <li
    data-test-dovetail-comment-thread
    data-state={{if @thread.root.attributes.resolvedAt 'resolved' 'open'}}
    style='display:flex;flex-direction:column;gap:0.5rem;padding:0.75rem;border:1px solid var(--border);border-radius:var(--radius)'
  >
    <ol style='list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:0.75rem'>
      {{#each (@view.entries @thread) key='comment.id' as |entry|}}
        <CommentItem @view={{@view}} @entry={{entry}} />
      {{/each}}
    </ol>
    <ThreadButtons @view={{@view}} @thread={{@thread}} />
    {{#if (@view.isReplying @thread)}}
      <ReplyForm @view={{@view}} @thread={{@thread}} />
    {{/if}}
  </li>
</template>

/**
 * The comments of a record: threads with replies, a field to write a comment, and buttons to
 * change, delete, resolve and open again. Each comment shows as plain text. Its `data-state` is
 * `empty` or `ready`.
 */
export default class Comments extends Component<CommentsSignature> {
  @tracked draft = ''
  @tracked replyTo: string | null = null
  @tracked replyDraft = ''
  @tracked editing: string | null = null
  @tracked editDraft = ''

  t: Translate = (message, values) => translate(this, message, values)

  get state(): string {
    return this.args.comments.comments.length ? 'ready' : 'empty'
  }

  get error(): string | null {
    const { error } = this.args.comments
    return error === null ? null : this.t(messages.commentError, { error })
  }

  entries = (thread: CommentThread): Entry[] => [
    { comment: thread.root, reply: false },
    ...thread.replies.map(comment => ({ comment, reply: true })),
  ]

  author = (comment: CommentResource): string =>
    comment.attributes.authorName ?? this.t(messages.commentUnknownAuthor)

  time = (iso: string): string => (this.args.formatTime ?? browserTime)(iso)

  stateOf = (comment: CommentResource): string => {
    if (comment.attributes.deletedAt) return 'deleted'
    return comment.attributes.editedAt ? 'edited' : 'ok'
  }

  isEditing = (comment: CommentResource): boolean => this.editing === comment.id
  isReplying = (thread: CommentThread): boolean => this.replyTo === thread.root.id
  canEdit = (comment: CommentResource): boolean => this.args.comments.isMine(comment)
  canDelete = (comment: CommentResource): boolean =>
    this.args.comments.isMine(comment) || this.args.canModerate === true
  isBlank = (text: string): boolean => text.trim() === ''

  setDraft = (value: string): void => {
    this.draft = value
  }

  setReplyDraft = (value: string): void => {
    this.replyDraft = value
  }

  setEditDraft = (value: string): void => {
    this.editDraft = value
  }

  #mentions(body: string): { mentions?: string[] } {
    const mentions = mentionsIn(body, this.args.people ?? [])
    return mentions.length ? { mentions } : {}
  }

  submit = async (event: Event): Promise<void> => {
    event.preventDefault()
    if (this.isBlank(this.draft)) return
    if (await this.args.comments.add(this.draft, this.#mentions(this.draft))) this.draft = ''
  }

  startReply = (thread: CommentThread): void => {
    this.replyTo = this.isReplying(thread) ? null : thread.root.id
    this.replyDraft = ''
  }

  submitReply = async (thread: CommentThread, event: Event): Promise<void> => {
    event.preventDefault()
    if (this.isBlank(this.replyDraft)) return
    const sent = await this.args.comments.add(this.replyDraft, {
      parentId: thread.root.id,
      ...this.#mentions(this.replyDraft),
    })
    if (sent) this.replyTo = null
  }

  startEdit = (comment: CommentResource): void => {
    this.editing = comment.id
    this.editDraft = comment.attributes.body
  }

  stopEdit = (): void => {
    this.editing = null
  }

  submitEdit = async (comment: CommentResource, event: Event): Promise<void> => {
    event.preventDefault()
    if (this.isBlank(this.editDraft)) return
    if (await this.args.comments.edit(comment.id, this.editDraft)) this.editing = null
  }

  remove = (comment: CommentResource): void => void this.args.comments.remove(comment.id)

  toggleResolved = (thread: CommentThread): void => {
    const { comments } = this.args
    void (thread.root.attributes.resolvedAt
      ? comments.reopen(thread.root.id)
      : comments.resolve(thread.root.id))
  }

  <template>
    <section
      aria-label={{this.t messages.commentsLabel}}
      aria-busy={{if @comments.pending 'true'}}
      data-test-dovetail-comments
      data-state={{this.state}}
      style='display:flex;flex-direction:column;gap:0.75rem;color:var(--foreground)'
      ...attributes
    >
      {{#if @comments.threads.length}}
        <ol
          style='list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:0.75rem'
        >
          {{#each @comments.threads key='root.id' as |thread|}}
            <Thread @view={{this}} @thread={{thread}} />
          {{/each}}
        </ol>
      {{else}}
        <EmptyNotice
          @title={{this.t messages.commentsEmptyTitle}}
          @description={{this.t messages.commentsEmptyDescription}}
          data-test-dovetail-comments-empty
        />
      {{/if}}
      {{#if this.error}}
        <p
          role='alert'
          style='margin:0;font-size:0.8125rem;color:var(--destructive)'
          data-test-dovetail-comments-error
        >{{this.error}}</p>
      {{/if}}
      <form
        aria-label={{this.t messages.commentFieldLabel}}
        style='display:flex;flex-direction:column;align-items:flex-start;gap:0.5rem'
        {{on 'submit' this.submit}}
      >
        <Textarea
          @value={{this.draft}}
          @onValueChange={{this.setDraft}}
          aria-label={{this.t messages.commentFieldLabel}}
          placeholder={{this.t messages.commentFieldLabel}}
          data-test-dovetail-comment-field
        />
        <Button
          @size='sm'
          type='submit'
          disabled={{@comments.pending}}
          data-test-dovetail-comment-submit
        >{{this.t messages.commentSubmit}}</Button>
      </form>
    </section>
  </template>
}
