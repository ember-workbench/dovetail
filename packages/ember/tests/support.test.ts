import { describe, expect, it } from 'vitest'
import type { Connection } from '@dovetail-ts/core'
import type {
  FeedMessage,
  Resource,
  StoreOp,
  SupportConversationAttributes,
  SupportMessageAttributes,
} from '@dovetail-ts/protocol'
import { LiveSupport, LiveSupportInbox } from '../src/support.ts'

/** The part of a connection that the support chat uses. A test sends the feeds. */
class Feeds {
  feeds = new Map<string, Set<(message: FeedMessage) => void>>()
  resets = new Map<string, Set<() => void>>()
  held: string[] = []

  onFeed(room: string, listener: (message: FeedMessage) => void): () => void {
    const set = this.feeds.get(room) ?? new Set()
    this.feeds.set(room, set.add(listener))
    return () => set.delete(listener)
  }

  onReset(room: string, listener: () => void): () => void {
    const set = this.resets.get(room) ?? new Set()
    this.resets.set(room, set.add(listener))
    return () => set.delete(listener)
  }

  retain(room: string): () => void {
    this.held.push(room)
    return () => void this.held.splice(this.held.indexOf(room), 1)
  }

  send(room: string, ...resources: Resource[]): void {
    const ops: StoreOp[] = resources.map(data => ({ op: 'upsert', document: { data } }))
    for (const listener of this.feeds.get(room) ?? [])
      listener({ type: 'feed', room, cursor: 'c1', ops })
  }

  reset(room: string): void {
    for (const listener of this.resets.get(room) ?? []) listener()
  }
}

const at = (minute: number) => new Date(Date.UTC(2026, 11, 11, 9, minute)).toISOString()

function conversation(
  id: string,
  attributes: Partial<SupportConversationAttributes> = {},
  customer = 'u1',
): Resource {
  return {
    type: 'support-conversation',
    id,
    attributes: {
      subject: null,
      state: 'open',
      customerName: 'Ana',
      assigneeName: null,
      lastMessage: 'Hi',
      lastMessageAt: at(0),
      waitingOn: 'agent',
      customerUnread: 0,
      agentUnread: 1,
      createdAt: at(0),
      closedAt: null,
      traceparent: null,
      ...attributes,
    },
    relationships: {
      customer: { data: { type: 'user', id: customer } },
      assignee: { data: null },
    },
  }
}

function message(
  id: string,
  body: string,
  attributes: Partial<SupportMessageAttributes> = {},
  author = 'u1',
  of = 's1',
): Resource {
  return {
    type: 'support-message',
    id,
    attributes: {
      body,
      role: 'customer',
      event: null,
      authorName: 'Ana',
      createdAt: at(0),
      traceparent: null,
      ...attributes,
    },
    relationships: {
      author: { data: { type: 'user', id: author } },
      conversation: { data: { type: 'support-conversation', id: of } },
    },
  }
}

/** A fetch that keeps each request and gives the next answer of the test. */
function http() {
  const requests: { url: string; body: Record<string, unknown>; token: string | null }[] = []
  const answers: { status: number; body: unknown }[] = []
  const fetch = (url: string, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers)
    requests.push({
      url,
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      token: headers.get('authorization'),
    })
    const next = answers.shift() ?? { status: 200, body: { data: null } }
    return Promise.resolve(new Response(JSON.stringify(next.body), { status: next.status }))
  }
  return { requests, answers, fetch }
}

function customer() {
  const feeds = new Feeds()
  const web = http()
  const chat = new LiveSupport(feeds as unknown as Connection, {
    url: '/dovetail/support',
    userId: 'u1',
    fetch: web.fetch,
    getToken: () => 't1',
  })
  return { feeds, chat, ...web }
}

function agents() {
  const feeds = new Feeds()
  const web = http()
  const inbox = new LiveSupportInbox(feeds as unknown as Connection, {
    url: '/dovetail/support',
    userId: 'a1',
    fetch: web.fetch,
  })
  return { feeds, inbox, ...web }
}

const bodies = (chat: LiveSupport) => chat.messages.map(m => m.attributes.body)

describe('LiveSupport for a customer', () => {
  it('reads the own per-user room, and has the conversation and its messages', () => {
    const { feeds, chat } = customer()
    expect(feeds.held).toEqual(['user:u1'])
    expect(chat.role).toBe('customer')
    expect(chat.conversation).toBeNull()
    expect(chat.messages).toEqual([])
    feeds.send('user:u1', conversation('s1'), message('m1', 'Hi'))
    feeds.send('user:u1', message('m2', 'Hello', { role: 'agent', createdAt: at(1) }, 'a1'))
    expect(chat.conversation?.id).toBe('s1')
    expect(bodies(chat)).toEqual(['Hi', 'Hello'])
    expect(chat.isMine(chat.messages[0]!)).toBe(true)
    expect(chat.isMine(chat.messages[1]!)).toBe(false)
  })

  it('shows the newest conversation, and ignores other records and the conversations of other users', () => {
    const { feeds, chat } = customer()
    feeds.send(
      'user:u1',
      conversation('s1', { state: 'closed' }),
      message('m1', 'Old'),
      { type: 'notification', id: 'n1', attributes: {} },
      conversation('s9', {}, 'u2'),
    )
    feeds.send('user:u1', conversation('s2', { createdAt: at(5) }))
    feeds.send('user:u1', message('m2', 'New', { createdAt: at(5) }, 'u1', 's2'))
    expect(chat.conversation?.id).toBe('s2')
    expect(bodies(chat)).toEqual(['New'])
    feeds.send('user:u1', conversation('s1', { state: 'open' }))
    expect(chat.conversation?.id).toBe('s2')
  })

  it('has the count of the messages that the customer did not read', () => {
    const { feeds, chat } = customer()
    expect(chat.unread).toBe(0)
    feeds.send('user:u1', conversation('s1', { customerUnread: 2, agentUnread: 5 }))
    expect(chat.unread).toBe(2)
  })

  it('starts a conversation with the first message, and sends the next ones into it', async () => {
    const { feeds, chat, requests, answers } = customer()
    answers.push({
      status: 200,
      body: { data: conversation('s1'), included: [message('m1', 'Hi')] },
    })
    await chat.send(' Hi ')
    expect(requests[0]).toEqual({
      url: '/dovetail/support',
      body: { action: 'start', body: ' Hi ' },
      token: 'Bearer t1',
    })
    // The answer shows the conversation when the feed is late.
    expect(chat.conversation?.id).toBe('s1')
    expect(bodies(chat)).toEqual(['Hi'])
    answers.push({ status: 200, body: { data: message('m2', 'More', { createdAt: at(1) }) } })
    await chat.send('More')
    expect(requests[1]?.body).toEqual({ action: 'send', conversationId: 's1', body: 'More' })
    expect(bodies(chat)).toEqual(['Hi', 'More'])
    // The feed gives the same message again: it shows only once.
    feeds.send('user:u1', message('m2', 'More', { createdAt: at(1) }))
    expect(bodies(chat)).toEqual(['Hi', 'More'])
  })

  it('starts a new conversation when the last one is closed', async () => {
    const { feeds, chat, requests } = customer()
    feeds.send('user:u1', conversation('s1', { state: 'closed' }))
    await chat.send('Again')
    expect(requests[0]?.body).toEqual({ action: 'start', body: 'Again' })
  })

  it('closes, opens again and reads the conversation', async () => {
    const { feeds, chat, requests, answers } = customer()
    feeds.send('user:u1', conversation('s1', { customerUnread: 1 }))
    answers.push({ status: 200, body: { data: conversation('s1', { customerUnread: 0 }) } })
    await chat.read()
    expect(chat.unread).toBe(0)
    await chat.read()
    await chat.close()
    await chat.reopen()
    expect(requests.map(r => r.body)).toEqual([
      { action: 'read', conversationId: 's1' },
      { action: 'close', conversationId: 's1' },
      { action: 'reopen', conversationId: 's1' },
    ])
  })

  it('reads in the background: no pending state, and no error for the user', async () => {
    const { feeds, chat, answers } = customer()
    feeds.send('user:u1', conversation('s1', { customerUnread: 1 }))
    answers.push({ status: 500, body: {} })
    const reading = chat.read()
    // The Send button is disabled while `pending` is true, and a read must not do that.
    expect(chat.pending).toBe(false)
    expect(await reading).toBe(false)
    expect(chat.error).toBeNull()
    const closing = chat.close()
    expect(chat.pending).toBe(true)
    await closing
  })

  it('has the error of a request that failed, and clears it after a good one', async () => {
    const { feeds, chat, answers } = customer()
    feeds.send('user:u1', conversation('s1'))
    answers.push({ status: 422, body: { errors: [{ title: 'The message is empty' }] } })
    const sending = chat.send('  ')
    expect(chat.pending).toBe(true)
    expect(await sending).toBe(false)
    expect(chat.pending).toBe(false)
    expect(chat.error).toBe('The message is empty')
    answers.push({ status: 500, body: null })
    await chat.send('Hi')
    expect(chat.error).toBe('The server answered 500.')
    expect(await chat.send('Hi')).toBe(true)
    expect(chat.error).toBeNull()
  })

  it('drops the state on a reset join, and leaves the room on destroy', () => {
    const { feeds, chat } = customer()
    feeds.send('user:u1', conversation('s1'), message('m1', 'Hi'))
    feeds.reset('user:u1')
    expect(chat.conversation).toBeNull()
    expect(chat.messages).toEqual([])
    chat.destroy()
    expect(feeds.held).toEqual([])
  })
})

describe('LiveSupportInbox', () => {
  it('reads the inbox room, and has the conversations with the newest message first', () => {
    const { feeds, inbox } = agents()
    expect(feeds.held).toEqual(['support-inbox'])
    feeds.send(
      'support-inbox',
      conversation('s1', { lastMessageAt: at(1) }),
      conversation('s2', { lastMessageAt: at(3), agentUnread: 2 }, 'u2'),
      conversation('s3', { lastMessageAt: at(2), state: 'closed', agentUnread: 0 }, 'u3'),
      message('m1', 'Hi'),
    )
    expect(inbox.conversations.map(c => c.id)).toEqual(['s2', 's3', 's1'])
    expect(inbox.open.map(c => c.id)).toEqual(['s2', 's1'])
    expect(inbox.closed.map(c => c.id)).toEqual(['s3'])
    expect(inbox.unread).toBe(3)
    feeds.send('support-inbox', conversation('s1', { lastMessageAt: at(9) }))
    expect(inbox.conversations.map(c => c.id)).toEqual(['s1', 's2', 's3'])
  })

  it('opens one conversation in its room, as an agent', async () => {
    const { feeds, inbox, requests } = agents()
    feeds.send('support-inbox', conversation('s1'), conversation('s2', {}, 'u2'))
    expect(inbox.selected).toBeNull()
    const chat = inbox.select('s1')
    expect(inbox.selected).toBe(chat)
    expect(feeds.held).toEqual(['support-inbox', 'support:s1'])
    expect(chat.role).toBe('agent')
    // The conversation of the inbox shows before the room answers.
    expect(chat.conversation?.id).toBe('s1')
    feeds.send('support:s1', conversation('s1'), message('m1', 'Hi'))
    expect(bodies(chat)).toEqual(['Hi'])
    expect(chat.unread).toBe(1)
    expect(chat.isMine(chat.messages[0]!)).toBe(false)

    await chat.send('Hello')
    await chat.assign()
    await chat.unassign()
    expect(requests.map(r => r.body)).toEqual([
      { action: 'send', conversationId: 's1', body: 'Hello' },
      { action: 'assign', conversationId: 's1' },
      { action: 'assign', conversationId: 's1', assignee: null },
    ])

    expect(inbox.select('s1')).toBe(chat)
    inbox.select('s2')
    expect(feeds.held).toEqual(['support-inbox', 'support:s2'])
    inbox.select(null)
    expect(inbox.selected).toBeNull()
    expect(feeds.held).toEqual(['support-inbox'])
  })

  it('does not start a conversation for an agent', async () => {
    const { feeds, inbox, requests } = agents()
    feeds.send('support-inbox', conversation('s1', { state: 'closed' }))
    const chat = inbox.select('s1')
    expect(await chat.send('Hi')).toBe(false)
    expect(requests).toEqual([])
  })

  it('leaves each room on destroy', () => {
    const { feeds, inbox } = agents()
    feeds.send('support-inbox', conversation('s1'))
    inbox.select('s1')
    inbox.destroy()
    expect(feeds.held).toEqual([])
  })
})
