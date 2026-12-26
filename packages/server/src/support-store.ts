// The store of the support chat: the conversations and their messages.
import type { SupportConversationResource, SupportMessageResource } from '@dovetail-ts/protocol'

type Maybe<T> = T | Promise<T>

/**
 * Keeps the conversations and the messages. The memory store is for one process and for tests:
 * give a store on your database for production. Each method can give a promise.
 */
export interface SupportStore {
  conversation(id: string): Maybe<SupportConversationResource | undefined>
  /** Stores a new conversation, or the new state of a conversation. */
  saveConversation(conversation: SupportConversationResource): Maybe<void>
  /** The newest conversation of a customer. */
  latest(customerId: string): Maybe<SupportConversationResource | undefined>
  /** The conversations, the one with the newest message first. `limit` is the most to give. */
  inbox(limit: number): Maybe<readonly SupportConversationResource[]>
  addMessage(message: SupportMessageResource): Maybe<void>
  /** The last `limit` messages of a conversation, the oldest first. */
  messages(conversationId: string, limit: number): Maybe<readonly SupportMessageResource[]>
}

/** The conversations in the memory of one process. For one process, and for tests. */
export class MemorySupportStore implements SupportStore {
  readonly #conversations = new Map<string, SupportConversationResource>()
  readonly #messages = new Map<string, SupportMessageResource[]>()

  conversation(id: string): SupportConversationResource | undefined {
    const found = this.#conversations.get(id)
    return found && structuredClone(found)
  }

  saveConversation(conversation: SupportConversationResource): void {
    this.#conversations.set(conversation.id, structuredClone(conversation))
  }

  latest(customerId: string): SupportConversationResource | undefined {
    const own = [...this.#conversations.values()].filter(
      conversation => conversation.relationships.customer.data.id === customerId,
    )
    const found = own.at(-1)
    return found && structuredClone(found)
  }

  inbox(limit: number): SupportConversationResource[] {
    const time = (conversation: SupportConversationResource) =>
      conversation.attributes.lastMessageAt ?? conversation.attributes.createdAt
    return [...this.#conversations.values()]
      .reverse()
      .sort((a, b) => time(b).localeCompare(time(a)))
      .slice(0, limit)
      .map(conversation => structuredClone(conversation))
  }

  addMessage(message: SupportMessageResource): void {
    const id = message.relationships.conversation.data.id
    const list = this.#messages.get(id) ?? []
    this.#messages.set(id, list)
    list.push(structuredClone(message))
  }

  messages(conversationId: string, limit: number): SupportMessageResource[] {
    const all = this.#messages.get(conversationId) ?? []
    return (limit > 0 ? all.slice(-limit) : []).map(message => structuredClone(message))
  }
}
