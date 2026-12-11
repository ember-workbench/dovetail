import Component from '@glimmer/component'
import { tracked } from '@glimmer/tracking'
import { on } from '@ember/modifier'
import { fn } from '@ember/helper'
import { htmlSafe } from '@ember/template'
import { Badge, Button, Empty, Textarea } from '@ember-joinery/ember'
import type { CommentResource } from '@dovetail-ts/protocol'
import { mentionsIn } from '../../comments.ts'
import type { CommentPerson, CommentThread, LiveComments } from '../../comments.ts'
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

const browserTime = (iso: string): string =>
  new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(iso),
  )

/** A reply is one step in from the first comment of its thread. */
const REPLY = htmlSafe('margin-inline-start:1.5rem')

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
            <li
              data-test-dovetail-comment-thread
              data-state={{if thread.root.attributes.resolvedAt 'resolved' 'open'}}
              style='display:flex;flex-direction:column;gap:0.5rem;padding:0.75rem;border:1px solid var(--border);border-radius:var(--radius)'
            >
              <ol
                style='list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:0.75rem'
              >
                {{#each (this.entries thread) key='comment.id' as |entry|}}
                  <li
                    data-test-dovetail-comment
                    data-comment-id={{entry.comment.id}}
                    data-state={{this.stateOf entry.comment}}
                    data-mine={{if (@comments.isMine entry.comment) 'true'}}
                    data-mentions-me={{if (@comments.mentionsMe entry.comment) 'true'}}
                    style={{if entry.reply REPLY}}
                  >
                    <div
                      style='display:flex;flex-wrap:wrap;align-items:center;gap:0.5rem;font-size:0.8125rem'
                    >
                      <strong data-test-dovetail-comment-author>{{this.author
                          entry.comment
                        }}</strong>
                      <time
                        datetime={{entry.comment.attributes.createdAt}}
                        style='color:var(--muted-foreground)'
                        data-test-dovetail-comment-time
                      >{{this.time entry.comment.attributes.createdAt}}</time>
                      {{#if entry.comment.attributes.editedAt}}
                        <span
                          style='color:var(--muted-foreground)'
                          data-test-dovetail-comment-edited
                        >{{this.t messages.commentEdited}}</span>
                      {{/if}}
                    </div>
                    {{#if entry.comment.attributes.deletedAt}}
                      <p
                        style='margin:0.25rem 0 0;font-style:italic;color:var(--muted-foreground)'
                        data-test-dovetail-comment-body
                      >{{this.t messages.commentDeleted}}</p>
                    {{else if (this.isEditing entry.comment)}}
                      <form
                        style='display:flex;flex-direction:column;align-items:flex-start;gap:0.5rem;margin-top:0.25rem'
                        {{on 'submit' (fn this.submitEdit entry.comment)}}
                      >
                        <Textarea
                          @value={{this.editDraft}}
                          @onValueChange={{this.setEditDraft}}
                          aria-label={{this.t messages.commentEditLabel}}
                          data-test-dovetail-comment-edit-field
                        />
                        <div style='display:flex;flex-wrap:wrap;align-items:center;gap:0.5rem'>
                          <Button
                            @size='sm'
                            type='submit'
                            disabled={{@comments.pending}}
                            data-test-dovetail-comment-save
                          >{{this.t messages.commentSave}}</Button>
                          <Button
                            @size='sm'
                            @variant='ghost'
                            type='button'
                            data-test-dovetail-comment-cancel
                            {{on 'click' this.stopEdit}}
                          >{{this.t messages.commentCancel}}</Button>
                        </div>
                      </form>
                    {{else}}
                      <p
                        style='margin:0.25rem 0 0;white-space:pre-wrap;overflow-wrap:anywhere'
                        data-test-dovetail-comment-body
                      >{{entry.comment.attributes.body}}</p>
                      {{#if (this.canDelete entry.comment)}}
                        <div style='display:flex;flex-wrap:wrap;align-items:center;gap:0.5rem'>
                          {{#if (this.canEdit entry.comment)}}
                            <Button
                              @size='sm'
                              @variant='ghost'
                              type='button'
                              data-test-dovetail-comment-edit
                              {{on 'click' (fn this.startEdit entry.comment)}}
                            >{{this.t messages.commentEdit}}</Button>
                          {{/if}}
                          <Button
                            @size='sm'
                            @variant='ghost'
                            type='button'
                            disabled={{@comments.pending}}
                            data-test-dovetail-comment-delete
                            {{on 'click' (fn this.remove entry.comment)}}
                          >{{this.t messages.commentDelete}}</Button>
                        </div>
                      {{/if}}
                    {{/if}}
                  </li>
                {{/each}}
              </ol>
              <div style='display:flex;flex-wrap:wrap;align-items:center;gap:0.5rem'>
                {{#if thread.root.attributes.resolvedAt}}
                  <Badge @variant='secondary' data-test-dovetail-comment-resolved>{{this.t
                      messages.commentResolved
                    }}</Badge>
                {{/if}}
                <Button
                  @size='sm'
                  @variant='outline'
                  type='button'
                  aria-expanded={{if (this.isReplying thread) 'true' 'false'}}
                  data-test-dovetail-comment-reply
                  {{on 'click' (fn this.startReply thread)}}
                >{{this.t messages.commentReply}}</Button>
                <Button
                  @size='sm'
                  @variant='outline'
                  type='button'
                  disabled={{@comments.pending}}
                  data-test-dovetail-comment-resolve
                  {{on 'click' (fn this.toggleResolved thread)}}
                >{{if
                    thread.root.attributes.resolvedAt
                    (this.t messages.commentReopen)
                    (this.t messages.commentResolve)
                  }}</Button>
              </div>
              {{#if (this.isReplying thread)}}
                <form
                  style='display:flex;flex-direction:column;align-items:flex-start;gap:0.5rem'
                  {{on 'submit' (fn this.submitReply thread)}}
                >
                  <Textarea
                    @value={{this.replyDraft}}
                    @onValueChange={{this.setReplyDraft}}
                    aria-label={{this.t messages.commentReplyLabel}}
                    data-test-dovetail-comment-reply-field
                  />
                  <Button
                    @size='sm'
                    type='submit'
                    disabled={{@comments.pending}}
                    data-test-dovetail-comment-reply-submit
                  >{{this.t messages.commentReply}}</Button>
                </form>
              {{/if}}
            </li>
          {{/each}}
        </ol>
      {{else}}
        <Empty data-test-dovetail-comments-empty as |e|>
          <e.Header>
            <e.Title>{{this.t messages.commentsEmptyTitle}}</e.Title>
            <e.Description>{{this.t messages.commentsEmptyDescription}}</e.Description>
          </e.Header>
        </Empty>
      {{/if}}
      {{#if this.error}}
        <p
          role='alert'
          style='margin:0;font-size:0.8125rem;color:var(--destructive)'
          data-test-dovetail-comments-error
        >{{this.error}}</p>
      {{/if}}
      <form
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
