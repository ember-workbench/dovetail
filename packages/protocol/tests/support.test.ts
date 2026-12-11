import { describe, expect, it } from 'vitest'
import {
  SUPPORT_ACTIONS,
  SUPPORT_CONVERSATION_TYPE,
  SUPPORT_INBOX_ROOM,
  SUPPORT_MAX_BODY,
  SUPPORT_MESSAGE_TYPE,
  isSupportConversation,
  isSupportMessage,
  isSupportRoom,
  supportRoom,
} from '../src/index.ts'

const conversation = {
  type: 'support-conversation',
  id: 's1',
  attributes: {
    subject: null,
    state: 'open',
    customerName: 'Ana',
    assigneeName: null,
    lastMessage: 'My export is empty',
    lastMessageAt: '2026-12-11T09:00:00.000Z',
    waitingOn: 'agent',
    customerUnread: 0,
    agentUnread: 1,
    createdAt: '2026-12-11T09:00:00.000Z',
    closedAt: null,
    traceparent: null,
  },
  relationships: {
    customer: { data: { type: 'user', id: 'u1' } },
    assignee: { data: null },
  },
}

const message = {
  type: 'support-message',
  id: 'm1',
  attributes: {
    body: 'My export is empty',
    role: 'customer',
    event: null,
    authorName: 'Ana',
    createdAt: '2026-12-11T09:00:00.000Z',
    traceparent: null,
  },
  relationships: {
    author: { data: { type: 'user', id: 'u1' } },
    conversation: { data: { type: 'support-conversation', id: 's1' } },
  },
}

describe('the support chat resources', () => {
  it('has the types, the actions and the limits', () => {
    expect(SUPPORT_CONVERSATION_TYPE).toBe('support-conversation')
    expect(SUPPORT_MESSAGE_TYPE).toBe('support-message')
    expect(SUPPORT_ACTIONS).toEqual(['start', 'send', 'close', 'reopen', 'assign', 'read'])
    expect(SUPPORT_MAX_BODY).toBe(5000)
  })

  it('gives the room of a conversation and knows the rooms of the agents', () => {
    expect(supportRoom('s1')).toBe('support:s1')
    expect(() => supportRoom('')).toThrow(/conversation id/)
    expect(SUPPORT_INBOX_ROOM).toBe('support-inbox')
    expect(isSupportRoom('support:s1')).toBe(true)
    expect(isSupportRoom('support-inbox')).toBe(true)
    expect(isSupportRoom('supporters')).toBe(false)
    expect(isSupportRoom('user:u1')).toBe(false)
  })

  it('knows a conversation', () => {
    expect(isSupportConversation(conversation)).toBe(true)
    expect(isSupportConversation(message)).toBe(false)
    expect(
      isSupportConversation({
        ...conversation,
        attributes: { ...conversation.attributes, state: 'x' },
      }),
    ).toBe(false)
    expect(isSupportConversation({ ...conversation, relationships: {} })).toBe(false)
  })

  it('knows a message', () => {
    expect(isSupportMessage(message)).toBe(true)
    expect(isSupportMessage(conversation)).toBe(false)
    expect(
      isSupportMessage({ ...message, attributes: { ...message.attributes, role: 'robot' } }),
    ).toBe(false)
    expect(isSupportMessage({ ...message, attributes: { ...message.attributes, body: 1 } })).toBe(
      false,
    )
    expect(isSupportMessage({ ...message, relationships: {} })).toBe(false)
  })
})
