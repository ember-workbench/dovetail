import { ByTestId, Harness, testId } from '@harnessed-ts/core'
import type { Query } from '@harnessed-ts/core'
import { DovetailHarness } from '../../dovetail-harness'

const trimmed = async (query: Query): Promise<string[]> =>
  (await query.texts()).map(text => text.trim())

/** One comment. `state()` is `ok`, `edited` or `deleted`. */
@Harness({ host: testId('dovetail-comment') })
export class CommentHarness extends DovetailHarness {
  @ByTestId('dovetail-comment-author') private accessor authorText!: Query
  @ByTestId('dovetail-comment-body') private accessor bodyText!: Query
  @ByTestId('dovetail-comment-time') private accessor timeText!: Query
  @ByTestId('dovetail-comment-edit') private accessor editButton!: Query
  @ByTestId('dovetail-comment-delete') private accessor deleteButton!: Query
  @ByTestId('dovetail-comment-edit-field') private accessor editField!: Query
  @ByTestId('dovetail-comment-save') private accessor saveButton!: Query

  /** The name of the author. */
  async author(): Promise<string> {
    return (await this.authorText.text()).trim()
  }

  /** The text of the comment. For a deleted comment, "This comment was deleted." */
  async body(): Promise<string> {
    return (await this.bodyText.text()).trim()
  }

  /** The time as the comment has it: an ISO 8601 date-time. */
  async at(): Promise<string | null> {
    return this.timeText.attribute('datetime')
  }

  /** True when the local user wrote the comment. */
  async isMine(): Promise<boolean> {
    return (await this.self.attribute('data-mine')) === 'true'
  }

  /** True when the comment mentions the local user. */
  async mentionsMe(): Promise<boolean> {
    return (await this.self.attribute('data-mentions-me')) === 'true'
  }

  /** The buttons that the comment shows: `edit` and `delete`. */
  async actions(): Promise<('edit' | 'delete')[]> {
    const actions: ('edit' | 'delete')[] = []
    if (!(await this.editButton.isAbsent())) actions.push('edit')
    if (!(await this.deleteButton.isAbsent())) actions.push('delete')
    return actions
  }

  /** Presses "Edit", writes `text` in place of the body and presses "Save". */
  async edit(text: string): Promise<void> {
    await this.editButton.click()
    await this.editField.fill(text)
    await this.saveButton.click()
  }

  /** Presses "Delete". */
  async remove(): Promise<void> {
    await this.deleteButton.click()
  }
}

/** One thread: a first comment and its replies. `state()` is `open` or `resolved`. */
@Harness({ host: testId('dovetail-comment-thread') })
export class CommentThreadHarness extends DovetailHarness {
  @ByTestId('dovetail-comment-body') private accessor bodyTexts!: Query
  @ByTestId('dovetail-comment-author') private accessor authorTexts!: Query
  @ByTestId('dovetail-comment-reply') private accessor replyButton!: Query
  @ByTestId('dovetail-comment-reply-field') private accessor replyField!: Query
  @ByTestId('dovetail-comment-reply-submit') private accessor replySubmit!: Query
  @ByTestId('dovetail-comment-resolve') private accessor resolveButton!: Query

  /** The comment at `index`: 0 is the first comment, and the replies follow. */
  comment(index: number): CommentHarness {
    return this.childHarness(CommentHarness).nth(index)
  }

  /** The texts of the comments: the first comment, then the replies. */
  async bodies(): Promise<string[]> {
    return trimmed(this.bodyTexts)
  }

  /** The names of the authors, in the order of the comments. */
  async authors(): Promise<string[]> {
    return trimmed(this.authorTexts)
  }

  /** Presses "Reply", writes `text` and sends it. */
  async reply(text: string): Promise<void> {
    await this.replyButton.click()
    await this.replyField.fill(text)
    await this.replySubmit.click()
  }

  /** Presses "Resolve" on an open thread, or "Open again" on a resolved one. */
  async toggleResolved(): Promise<void> {
    await this.resolveButton.click()
  }
}

/** `<Dovetail::Comments>`: the comments of a record. `state()` is `empty` or `ready`. */
@Harness({ host: testId('dovetail-comments') })
export class CommentsHarness extends DovetailHarness {
  @ByTestId('dovetail-comment-body') private accessor bodyTexts!: Query
  @ByTestId('dovetail-comment-thread') private accessor threadItems!: Query
  @ByTestId('dovetail-comments-error') private accessor errorText!: Query
  @ByTestId('dovetail-comment-field') private accessor field!: Query
  @ByTestId('dovetail-comment-submit') private accessor submitButton!: Query

  /** The thread at `index`, the oldest first. */
  thread(index: number): CommentThreadHarness {
    return this.childHarness(CommentThreadHarness).nth(index)
  }

  /** The texts of all the comments, thread by thread. */
  async bodies(): Promise<string[]> {
    return trimmed(this.bodyTexts)
  }

  /** The state of each thread: `open` or `resolved`. */
  async threadStates(): Promise<(string | null)[]> {
    const threads = await this.threadItems.all()
    return Promise.all(threads.map(thread => thread.attribute('data-state')))
  }

  /** The text of a request that failed, or null. */
  async error(): Promise<string | null> {
    return (await this.errorText.isAbsent()) ? null : (await this.errorText.text()).trim()
  }

  /** Writes `text` in the field at the bottom and presses "Comment". */
  async write(text: string): Promise<void> {
    await this.field.fill(text)
    await this.submitButton.click()
  }
}
