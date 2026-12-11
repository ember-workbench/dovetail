import { ByTestId, Harness, testId } from '@harnessed-ts/core'
import type { Query } from '@harnessed-ts/core'
import { DovetailHarness } from '../../dovetail-harness'

const clean = (text: string) => text.replace(/\s+/g, ' ').trim()

const textOf = async (query: Query): Promise<string | null> =>
  (await query.isAbsent()) ? null : clean(await query.text())

const present = async (query: Query): Promise<boolean> => !(await query.isAbsent())

/**
 * One message of a support conversation. `state()` is the side that wrote it: `customer`,
 * `agent`, or `system` for an event as "Sam closed the conversation".
 */
@Harness({ host: testId('dovetail-support-message') })
export class SupportMessageHarness extends DovetailHarness {
  @ByTestId('dovetail-support-message-author') private accessor authorText!: Query
  @ByTestId('dovetail-support-message-body') private accessor bodyText!: Query
  @ByTestId('dovetail-support-message-time') private accessor timeText!: Query

  /** The name of the author. Null for an event. */
  async author(): Promise<string | null> {
    return textOf(this.authorText)
  }

  /** The text of the message, or the text of the event. */
  async body(): Promise<string> {
    return clean(await this.bodyText.text())
  }

  /** The time of the message as an ISO 8601 date-time. */
  async at(): Promise<string | null> {
    return this.timeText.attribute('datetime')
  }

  /** True when the local user wrote the message. */
  async isMine(): Promise<boolean> {
    return (await this.self.attribute('data-mine')) === 'true'
  }
}

/**
 * `<Dovetail::SupportChat>`: one support conversation. `state()` is `empty` (the customer has
 * no conversation), `open` or `closed`.
 */
@Harness({ host: testId('dovetail-support-chat') })
export class SupportChatHarness extends DovetailHarness {
  @ByTestId('dovetail-support-title') private accessor titleText!: Query
  @ByTestId('dovetail-support-assignee') private accessor assigneeText!: Query
  @ByTestId('dovetail-support-message-body') private accessor bodyTexts!: Query
  @ByTestId('dovetail-support-empty') private accessor emptyState!: Query
  @ByTestId('dovetail-support-error') private accessor errorText!: Query
  @ByTestId('dovetail-support-field') private accessor field!: Query
  @ByTestId('dovetail-support-send') private accessor sendButton!: Query
  @ByTestId('dovetail-support-close') private accessor closeButton!: Query
  @ByTestId('dovetail-support-reopen') private accessor reopenButton!: Query
  @ByTestId('dovetail-support-assign') private accessor assignButton!: Query
  @ByTestId('dovetail-support-unassign') private accessor unassignButton!: Query

  /** The side of the user of this chat: `customer` or `agent`. */
  async role(): Promise<string | null> {
    return this.self.attribute('data-role')
  }

  async title(): Promise<string> {
    return clean(await this.titleText.text())
  }

  /** The agent of the conversation, as "With Sam" or "No agent yet". Null with no conversation. */
  async assignee(): Promise<string | null> {
    return textOf(this.assigneeText)
  }

  /** The message at `index`, the oldest first. */
  message(index: number): SupportMessageHarness {
    return this.childHarness(SupportMessageHarness).nth(index)
  }

  /** The texts of the messages and of the events, the oldest first. */
  async messages(): Promise<string[]> {
    return (await this.bodyTexts.texts()).map(clean)
  }

  /** The sides of the messages, the oldest first: `customer`, `agent` or `system`. */
  async roles(): Promise<(string | null)[]> {
    return this.childHarness(SupportMessageHarness).map(message => message.state())
  }

  /** The text of the empty state, or null when the conversation has messages. */
  async emptyText(): Promise<string | null> {
    return textOf(this.emptyState)
  }

  /** The text of a request that failed, or null. */
  async error(): Promise<string | null> {
    return textOf(this.errorText)
  }

  /** True when the chat has the field to write a message. */
  async canWrite(): Promise<boolean> {
    return present(this.field)
  }

  /** The label of the field, as "Write a message". Null when the chat has no field. */
  async fieldLabel(): Promise<string | null> {
    return (await this.field.isAbsent()) ? null : this.field.attribute('aria-label')
  }

  /** Writes `text` in the field and presses "Send". */
  async write(text: string): Promise<void> {
    await this.field.fill(text)
    await this.sendButton.click()
  }

  async canClose(): Promise<boolean> {
    return present(this.closeButton)
  }

  async close(): Promise<void> {
    await this.closeButton.click()
  }

  async canReopen(): Promise<boolean> {
    return present(this.reopenButton)
  }

  async reopen(): Promise<void> {
    await this.reopenButton.click()
  }

  /** True when the chat has the "Assign to me" button. */
  async canAssign(): Promise<boolean> {
    return present(this.assignButton)
  }

  async assign(): Promise<void> {
    await this.assignButton.click()
  }

  async canUnassign(): Promise<boolean> {
    return present(this.unassignButton)
  }

  async unassign(): Promise<void> {
    await this.unassignButton.click()
  }
}

/** `<Dovetail::SupportInbox>`: the conversations of each customer. `state()` is `empty` or `ready`. */
@Harness({ host: testId('dovetail-support-inbox') })
export class SupportInboxHarness extends DovetailHarness {
  @ByTestId('dovetail-support-inbox-item') private accessor items!: Query
  @ByTestId('dovetail-support-inbox-name') private accessor nameTexts!: Query
  @ByTestId('dovetail-support-inbox-excerpt') private accessor excerptTexts!: Query
  @ByTestId('dovetail-support-inbox-empty') private accessor emptyState!: Query
  @ByTestId('dovetail-support-inbox-choose') private accessor choosePrompt!: Query

  /** The names of the customers, the conversation with the newest message first. */
  async names(): Promise<string[]> {
    return (await this.nameTexts.texts()).map(clean)
  }

  /** The start of the last message of each conversation. */
  async excerpts(): Promise<string[]> {
    return (await this.excerptTexts.texts()).map(clean)
  }

  /** The state of each conversation: `open` or `closed`. */
  async states(): Promise<(string | null)[]> {
    const items = await this.items.all()
    return Promise.all(items.map(item => item.attribute('data-state')))
  }

  /** The whole text of the conversation at `index`, with its badges, as one line. */
  async summary(index: number): Promise<string> {
    return clean(await this.items.nth(index).text())
  }

  /** The index of the conversation that is open, or -1. */
  async selected(): Promise<number> {
    const items = await this.items.all()
    const current = await Promise.all(items.map(item => item.attribute('aria-current')))
    return current.indexOf('true')
  }

  /** Opens the conversation at `index`. */
  async select(index: number): Promise<void> {
    await this.items.nth(index).click()
  }

  /** The conversation that is open. */
  get chat(): SupportChatHarness {
    return this.childHarness(SupportChatHarness)
  }

  /** The text that asks the agent to choose a conversation. Null when one is open. */
  async chooseText(): Promise<string | null> {
    return textOf(this.choosePrompt)
  }

  /** The text of the empty state, or null when the inbox has conversations. */
  async emptyText(): Promise<string | null> {
    return textOf(this.emptyState)
  }
}
