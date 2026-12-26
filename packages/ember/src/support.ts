// Support chat, with tracked state. A server keeps the conversations (`supportChat` of
// `@dovetail-ts/server`, or the desk of the Rails or Django server) and sends them as resources
// in the store feed. A customer reads the own per-user room. An agent reads the inbox room and
// the room of one conversation. Each side writes with HTTP requests.
import { tracked } from '@glimmer/tracking'
import type { Connection } from '@dovetail-ts/core'
import {
  SUPPORT_INBOX_ROOM,
  isSupportConversation,
  isSupportMessage,
  supportRoom,
  userRoom,
} from '@dovetail-ts/protocol'
import type {
  Resource,
  StoreOp,
  SupportAction,
  SupportConversationResource,
  SupportMessageResource,
} from '@dovetail-ts/protocol'
import { resourcesOf } from './-private/feed.ts'
import { errorText, postAction } from './-private/request.ts'
import type { Answer } from './-private/request.ts'

export interface LiveSupportOptions {
  /** The URL of the support endpoint of the server, as `/dovetail/support`. */
  url: string
  /** The id of the local user. */
  userId: string
  /** Sends the HTTP requests. The default is the global `fetch`. */
  fetch?: (url: string, init?: RequestInit) => Promise<Response>
  /** The token of the user. It goes in `Authorization: Bearer <token>`. */
  getToken?: () => string | undefined | Promise<string | undefined>
}

interface AgentSide {
  /** The id of the conversation that the agent opened. */
  conversationId: string
  /** The conversation as the inbox has it, to show before the room answers. */
  conversation?: SupportConversationResource | undefined
}

type SupportRequest = { action: SupportAction } & Record<string, unknown>

const upserted = (ops: readonly StoreOp[]): Resource[] =>
  ops.flatMap(op => (op.op === 'upsert' ? resourcesOf(op.document.data) : []))

/**
 * One conversation, live. For a customer (`dovetail.support(owner)`), it is the newest
 * conversation of the user. For an agent, it is the conversation that the agent opened in the
 * inbox (`LiveSupportInbox.select`).
 */
export class LiveSupport {
  /** The conversation. Null while the customer has none. */
  @tracked conversation: SupportConversationResource | null = null
  /** The messages of the conversation, the oldest first. */
  @tracked messages: readonly SupportMessageResource[] = []
  /** The message of the last request that failed, or null. */
  @tracked error: string | null = null
  /** True while a request is in progress. */
  @tracked pending = false

  /** The side of the local user. */
  readonly role: 'customer' | 'agent'
  readonly #options: LiveSupportOptions
  readonly #only: string | null
  #byId = new Map<string, SupportMessageResource>()
  #stops: (() => void)[] = []
  #destroyed = false

  constructor(connection: Connection, options: LiveSupportOptions, agent?: AgentSide) {
    this.#options = options
    this.role = agent ? 'agent' : 'customer'
    this.#only = agent?.conversationId ?? null
    this.conversation = agent?.conversation ?? null
    const room = agent ? supportRoom(agent.conversationId) : userRoom(options.userId)
    this.#stops.push(
      connection.onFeed(room, message => {
        for (const each of upserted(message.ops)) this.#take(each)
        this.#publish()
      }),
      // A reset join: the server sends the conversation again, so the old state goes.
      connection.onReset(room, () => {
        this.#byId.clear()
        if (!agent) this.conversation = null
        this.#publish()
      }),
      connection.retain(room),
    )
  }

  /** The messages of the other side that the local user did not read. */
  get unread(): number {
    const attributes = this.conversation?.attributes
    if (!attributes) return 0
    return this.role === 'customer' ? attributes.customerUnread : attributes.agentUnread
  }

  /** True when the conversation is there and is not closed. */
  get isOpen(): boolean {
    return this.conversation?.attributes.state === 'open'
  }

  /** True when the local user wrote the message. */
  isMine = (message: SupportMessageResource): boolean =>
    message.relationships.author.data.id === this.#options.userId

  /**
   * Sends a message. For a customer with no open conversation, it starts one. Gives false
   * when the request failed: `error` has the message.
   */
  send = (body: string): Promise<boolean> => {
    if (this.conversation && this.isOpen)
      return this.#request({ action: 'send', conversationId: this.conversation.id, body })
    if (this.role === 'agent') return Promise.resolve(false)
    return this.#request({ action: 'start', body })
  }

  close = (): Promise<boolean> => this.#about('close')
  /** Opens the closed conversation again. */
  reopen = (): Promise<boolean> => this.#about('reopen')
  /** Gives the conversation to the local agent. */
  assign = (): Promise<boolean> => this.#about('assign')
  /** Gives the conversation to no agent. */
  unassign = (): Promise<boolean> => this.#about('assign', { assignee: null })

  /**
   * Tells the server that the local user read the conversation. It asks only with a count. The
   * request is in the background: it does not change `pending` or `error`.
   */
  read = (): Promise<boolean> =>
    this.unread > 0 && this.conversation
      ? this.#requestQuietly({ action: 'read', conversationId: this.conversation.id })
      : Promise.resolve(true)

  /** Leaves the room and stops. */
  destroy(): void {
    this.#destroyed = true
    for (const stop of this.#stops.splice(0)) stop()
  }

  #about(action: SupportAction, more: Record<string, unknown> = {}): Promise<boolean> {
    if (!this.conversation) return Promise.resolve(false)
    return this.#request({ action, conversationId: this.conversation.id, ...more })
  }

  async #request(request: SupportRequest): Promise<boolean> {
    this.pending = true
    try {
      const answer = await this.#post(request)
      this.error = null
      this.#receive(answer)
      return true
    } catch (error) {
      this.error = errorText(error)
      return false
    } finally {
      this.pending = false
    }
  }

  /** Sends a request in the background: it does not change `pending` or `error`. */
  async #requestQuietly(request: SupportRequest): Promise<boolean> {
    try {
      this.#receive(await this.#post(request))
      return true
    } catch {
      return false
    }
  }

  #post(request: SupportRequest): Promise<Answer | null> {
    return postAction(this.#options.url, this.#options, request)
  }

  /** The feed sends the resources of an answer too. This shows them when the feed is late. */
  #receive(answer: Answer | null): void {
    for (const each of [...resourcesOf(answer?.data), ...(answer?.included ?? [])]) this.#take(each)
    this.#publish()
  }

  #take(resource: Resource): void {
    if (this.#destroyed) return
    if (isSupportMessage(resource)) this.#byId.set(resource.id, resource)
    else if (isSupportConversation(resource) && this.#shows(resource)) this.conversation = resource
  }

  /** True when this is the conversation to show. */
  #shows(conversation: SupportConversationResource): boolean {
    if (this.#only !== null) return conversation.id === this.#only
    if (conversation.relationships.customer.data.id !== this.#options.userId) return false
    const current = this.conversation
    if (!current || current.id === conversation.id) return true
    // The customer sees the newest conversation. An older one does not come back.
    return conversation.attributes.createdAt > current.attributes.createdAt
  }

  #publish(): void {
    const id = this.conversation?.id
    // The sort is stable: two messages of the same time stay in the order of their arrival.
    this.messages = [...this.#byId.values()]
      .filter(message => message.relationships.conversation.data.id === id)
      .sort((a, b) => a.attributes.createdAt.localeCompare(b.attributes.createdAt))
  }
}

const activity = (conversation: SupportConversationResource): string =>
  conversation.attributes.lastMessageAt ?? conversation.attributes.createdAt

/** The conversations of each customer, live, for an agent. `dovetail.supportInbox(owner)` makes one. */
export class LiveSupportInbox {
  /** The conversations, the one with the newest message first. */
  @tracked conversations: readonly SupportConversationResource[] = []
  /** The conversation that the agent opened, or null. */
  @tracked selected: LiveSupport | null = null

  readonly #connection: Connection
  readonly #options: LiveSupportOptions
  #byId = new Map<string, SupportConversationResource>()
  #stops: (() => void)[] = []

  constructor(connection: Connection, options: LiveSupportOptions) {
    this.#connection = connection
    this.#options = options
    this.#stops.push(
      connection.onFeed(SUPPORT_INBOX_ROOM, message => {
        for (const each of upserted(message.ops))
          if (isSupportConversation(each)) this.#byId.set(each.id, each)
        this.#publish()
      }),
      connection.onReset(SUPPORT_INBOX_ROOM, () => {
        this.#byId.clear()
        this.#publish()
      }),
      connection.retain(SUPPORT_INBOX_ROOM),
    )
  }

  get open(): readonly SupportConversationResource[] {
    return this.conversations.filter(conversation => conversation.attributes.state === 'open')
  }

  get closed(): readonly SupportConversationResource[] {
    return this.conversations.filter(conversation => conversation.attributes.state === 'closed')
  }

  /** The messages of customers that no agent read, in all the conversations. */
  get unread(): number {
    return this.conversations.reduce((sum, each) => sum + each.attributes.agentUnread, 0)
  }

  /** The id of the conversation that the agent opened, or null. */
  get selectedId(): string | null {
    // `selected` is tracked, so a template that reads the id renders again on `select()`.
    return this.selected ? this.#selectedId : null
  }

  /** Opens a conversation: joins its room and gives its chat. `null` closes the open one. */
  select(id: string): LiveSupport
  select(id: null): null
  select(id: string | null): LiveSupport | null {
    if (id !== null && this.#selectedId === id && this.selected) return this.selected
    this.selected?.destroy()
    this.#selectedId = id
    this.selected =
      id === null
        ? null
        : new LiveSupport(this.#connection, this.#options, {
            conversationId: id,
            conversation: this.#byId.get(id),
          })
    return this.selected
  }

  #selectedId: string | null = null

  /** Leaves the rooms and stops. */
  destroy(): void {
    this.selected?.destroy()
    for (const stop of this.#stops.splice(0)) stop()
  }

  #publish(): void {
    this.conversations = [...this.#byId.values()].sort((a, b) =>
      activity(b).localeCompare(activity(a)),
    )
  }
}
