// The support chat resources: a conversation between a customer and the support agents, and
// its messages. A server sends them through the store feed, so they need no new message. A
// client writes with an HTTP request.
import type { Resource, ResourceIdentifier } from './messages'

export const SUPPORT_CONVERSATION_TYPE = 'support-conversation'
export const SUPPORT_MESSAGE_TYPE = 'support-message'

/** What a client asks. `start` makes a conversation with its first message. */
export const SUPPORT_ACTIONS = ['start', 'send', 'close', 'reopen', 'assign', 'read'] as const
export type SupportAction = (typeof SUPPORT_ACTIONS)[number]

export const SUPPORT_STATES = ['open', 'closed'] as const
export type SupportState = (typeof SUPPORT_STATES)[number]

/** Who wrote a message. A `system` message tells an event, as "closed". */
export const SUPPORT_ROLES = ['customer', 'agent', 'system'] as const
export type SupportRole = (typeof SUPPORT_ROLES)[number]

/** The events that a `system` message tells. */
export const SUPPORT_EVENTS = ['closed', 'reopened', 'assigned'] as const
export type SupportEvent = (typeof SUPPORT_EVENTS)[number]

/** The most characters of the body of a message. */
export const SUPPORT_MAX_BODY = 5000
/** The most characters of the subject of a conversation. */
export const SUPPORT_MAX_SUBJECT = 200

/** The room of the agents: each conversation goes there. Only an agent can join it. */
export const SUPPORT_INBOX_ROOM = 'support-inbox'

export type SupportConversationAttributes = {
  subject: string | null
  state: SupportState
  /** The name of the customer, for a person. Null when the server has none. */
  customerName: string | null
  /** The name of the agent that has the conversation. Null when no agent has it. */
  assigneeName: string | null
  /** The start of the last message. It is plain text. */
  lastMessage: string | null
  /** An ISO 8601 date-time. */
  lastMessageAt: string | null
  /** Who must answer: the side that did not write the last message. Null when closed. */
  waitingOn: 'agent' | 'customer' | null
  /** The messages of the agents that the customer did not read. */
  customerUnread: number
  /** The messages of the customer that no agent read. */
  agentUnread: number
  createdAt: string
  closedAt: string | null
  /** The W3C trace context of the request that started the conversation. */
  traceparent: string | null
}

export interface SupportConversationResource extends Resource {
  type: typeof SUPPORT_CONVERSATION_TYPE
  id: string
  attributes: SupportConversationAttributes
  relationships: {
    customer: { data: ResourceIdentifier }
    assignee: { data: ResourceIdentifier | null }
  }
}

export type SupportMessageAttributes = {
  /** The text. It is plain text: a client shows it as text, never as HTML. Empty for an event. */
  body: string
  role: SupportRole
  /** The event of a `system` message. Null for a message of a person. */
  event: SupportEvent | null
  /** The name of the author, for a person. Null when the server has none. */
  authorName: string | null
  createdAt: string
  /** The W3C trace context of the request that wrote the message. */
  traceparent: string | null
}

export interface SupportMessageResource extends Resource {
  type: typeof SUPPORT_MESSAGE_TYPE
  id: string
  attributes: SupportMessageAttributes
  relationships: {
    author: { data: ResourceIdentifier }
    conversation: { data: ResourceIdentifier }
  }
}

/** The room of one conversation, for the agents. The customer reads the own per-user room. */
export function supportRoom(conversationId: string): string {
  if (!conversationId) throw new Error('dovetail: supportRoom needs a conversation id')
  return `support:${conversationId}`
}

/** True for the inbox room and for the room of a conversation: the rooms of the agents. */
export function isSupportRoom(room: string): boolean {
  return room === SUPPORT_INBOX_ROOM || room.startsWith('support:')
}

const refOf = (resource: Resource, name: string): unknown =>
  (resource.relationships as Record<string, { data?: unknown } | undefined> | undefined)?.[name]
    ?.data

const isRef = (value: unknown) =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** True for a resource that is a conversation with a state that this version knows. */
export function isSupportConversation(resource: Resource): resource is SupportConversationResource {
  const attributes = resource.attributes
  return (
    resource.type === SUPPORT_CONVERSATION_TYPE &&
    SUPPORT_STATES.some(state => state === attributes?.['state']) &&
    typeof attributes?.['createdAt'] === 'string' &&
    isRef(refOf(resource, 'customer'))
  )
}

/** True for a resource that is a message with a role that this version knows. */
export function isSupportMessage(resource: Resource): resource is SupportMessageResource {
  const attributes = resource.attributes
  return (
    resource.type === SUPPORT_MESSAGE_TYPE &&
    typeof attributes?.['body'] === 'string' &&
    typeof attributes['createdAt'] === 'string' &&
    SUPPORT_ROLES.some(role => role === attributes['role']) &&
    isRef(refOf(resource, 'author')) &&
    isRef(refOf(resource, 'conversation'))
  )
}
