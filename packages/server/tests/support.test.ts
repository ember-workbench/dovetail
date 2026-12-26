import { describe, expect, it } from 'vitest'
import type {
  JsonApiDocument,
  Resource,
  SupportConversationResource,
  SupportMessageResource,
} from '@dovetail-ts/protocol'
import { FakeClock } from '../../test-support/src/index.ts'
import { MemorySupportStore, supportChat } from '../src/index.ts'
import type { OtelApi, RoomGuard, SnapshotProvider, SupportChatOptions } from '../src/index.ts'

const START = Date.parse('2026-12-11T09:00:00.000Z')
const AT = '2026-12-11T09:00:00.000Z'
const ana = { id: 'u1', name: 'Ana' }
const ben = { id: 'u2', name: 'Ben' }
const sam = { id: 'a1', name: 'Sam', agent: true }
const kim = { id: 'a2', name: 'Kim', agent: true }
type Person = { id: string; name: string; agent?: boolean }
const people: Person[] = [ana, ben, sam, kim]

/** A server that keeps each publish. Tokens are user ids. */
function setup(options: SupportChatOptions<Person> = {}) {
  const clock = new FakeClock(START)
  const feed: { room: string; resource: Resource }[] = []
  const providers: SnapshotProvider<Person>[] = []
  const guards: RoomGuard<Person>[] = []
  let next = 0
  const server = {
    publish(room: string, document: JsonApiDocument) {
      feed.push({ room, resource: structuredClone(document.data as Resource) })
      return 'c1'
    },
    snapshot(provider: SnapshotProvider<Person>) {
      providers.push(provider)
      return () => void providers.splice(providers.indexOf(provider), 1)
    },
    guard(rule: RoomGuard<Person>) {
      guards.push(rule)
      return () => void guards.splice(guards.indexOf(rule), 1)
    },
    authenticate: (token: string | undefined) =>
      Promise.resolve(people.find(user => user.id === token) ?? null),
  }
  const support = supportChat(server, {
    clock,
    id: () => `x${++next}`,
    isAgent: user => user.agent === true,
    ...options,
  })
  const snapshot = async (room: string, user: Person | null = null) =>
    (await Promise.all(providers.map(p => p(room, user))))
      .flatMap(d => d ?? [])
      .flatMap(d => d.data as Resource[])
  const post = (token: string | null, body: unknown) =>
    support.fetch(
      new Request('https://app.test/dovetail/support', {
        method: 'POST',
        headers: token ? { authorization: `Bearer ${token}` } : {},
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
    )
  /** The rooms that got a resource, and takes the feed. */
  const sent = () => feed.splice(0).map(entry => `${entry.room} ${entry.resource.type}`)
  return { clock, feed, support, snapshot, providers, guards, post, sent }
}

const conversationOf = (
  id: string,
  attributes: Partial<SupportConversationResource['attributes']> = {},
  assignee: string | null = null,
) => ({
  type: 'support-conversation',
  id,
  attributes: {
    subject: null,
    state: 'open',
    customerName: 'Ana',
    assigneeName: null,
    lastMessage: 'My export is empty',
    lastMessageAt: AT,
    waitingOn: 'agent',
    customerUnread: 0,
    agentUnread: 1,
    createdAt: AT,
    closedAt: null,
    traceparent: null,
    ...attributes,
  },
  relationships: {
    customer: { data: { type: 'user', id: 'u1' } },
    assignee: { data: assignee ? { type: 'user', id: assignee } : null },
  },
})

const messageOf = (
  id: string,
  author: Person,
  body: string,
  attributes: Partial<SupportMessageResource['attributes']> = {},
  conversation = 'x1',
) => ({
  type: 'support-message',
  id,
  attributes: {
    body,
    role: author.agent ? 'agent' : 'customer',
    event: null,
    authorName: author.name,
    createdAt: AT,
    traceparent: null,
    ...attributes,
  },
  relationships: {
    author: { data: { type: 'user', id: author.id } },
    conversation: { data: { type: 'support-conversation', id: conversation } },
  },
})

describe('supportChat', () => {
  it('starts a conversation with its first message, for the customer and for the agents', async () => {
    const { support, feed } = setup()
    const started = await support.start({ customer: ana, body: '  My export is empty  ' })
    expect(started.conversation).toEqual(conversationOf('x1'))
    expect(started.message).toEqual(messageOf('x2', ana, 'My export is empty'))
    expect(feed.map(entry => `${entry.room} ${entry.resource.id}`)).toEqual([
      'support-inbox x1',
      'support:x1 x1',
      'user:u1 x1',
      'support:x1 x2',
      'user:u1 x2',
    ])
    expect(await support.conversation('x1')).toEqual(started.conversation)
    expect(await support.messages('x1')).toEqual([started.message])
  })

  it('takes a subject, and refuses a bad body or subject', async () => {
    const { support } = setup()
    const { conversation } = await support.start({ customer: ana, body: 'Hi', subject: ' Export ' })
    expect(conversation.attributes.subject).toBe('Export')
    await expect(support.start({ customer: ben, body: '  ' })).rejects.toThrow(/empty/)
    await expect(support.start({ customer: ben, body: 'x'.repeat(5001) })).rejects.toThrow(/5000/)
    await expect(
      support.start({ customer: ben, body: 'Hi', subject: 'x'.repeat(201) }),
    ).rejects.toThrow(/200/)
  })

  it('puts a second start of a customer into the open conversation', async () => {
    const { support } = setup()
    await support.start({ customer: ana, body: 'One' })
    const again = await support.start({ customer: ana, body: 'Two', subject: 'Other' })
    expect(again.conversation.id).toBe('x1')
    expect(again.conversation.attributes).toMatchObject({ subject: null, agentUnread: 2 })
    expect((await support.messages('x1')).map(m => m.attributes.body)).toEqual(['One', 'Two'])
    await support.close('x1', ana)
    const fresh = await support.start({ customer: ana, body: 'Three' })
    expect(fresh.conversation.id).not.toBe('x1')
  })

  it('sends the message of an agent, gives the conversation to that agent, and counts', async () => {
    const { support, sent } = setup()
    await support.start({ customer: ana, body: 'My export is empty' })
    sent()
    const reply = await support.send({ conversationId: 'x1', author: sam, body: 'I will look' })
    expect(reply).toEqual(messageOf('x3', sam, 'I will look'))
    expect(await support.conversation('x1')).toEqual(
      conversationOf(
        'x1',
        {
          lastMessage: 'I will look',
          waitingOn: 'customer',
          customerUnread: 1,
          agentUnread: 0,
          assigneeName: 'Sam',
        },
        'a1',
      ),
    )
    expect(sent()).toEqual([
      'support-inbox support-conversation',
      'support:x1 support-conversation',
      'user:u1 support-conversation',
      'support:x1 support-message',
      'user:u1 support-message',
    ])
    await support.send({ conversationId: 'x1', author: kim, body: 'Me too' })
    await support.send({ conversationId: 'x1', author: ana, body: 'Thanks' })
    expect((await support.conversation('x1'))?.attributes).toMatchObject({
      waitingOn: 'agent',
      customerUnread: 0,
      agentUnread: 1,
      assigneeName: 'Sam',
    })
  })

  it('keeps only the start of a long message on the conversation', async () => {
    const { support } = setup()
    const { conversation } = await support.start({ customer: ana, body: 'x'.repeat(300) })
    expect(conversation.attributes.lastMessage).toBe(`${'x'.repeat(139)}…`)
  })

  it('refuses a message of a user that is not in the conversation, and one to a closed conversation', async () => {
    const { support } = setup()
    await support.start({ customer: ana, body: 'Hi' })
    await expect(
      support.send({ conversationId: 'x1', author: ben, body: 'Hi' }),
    ).rejects.toMatchObject({ status: 404 })
    await expect(
      support.send({ conversationId: 'none', author: sam, body: 'Hi' }),
    ).rejects.toMatchObject({ status: 404 })
    await support.close('x1', sam)
    await expect(
      support.send({ conversationId: 'x1', author: ana, body: 'Hi' }),
    ).rejects.toMatchObject({ status: 422 })
  })

  it('closes and opens a conversation again, with a message for each event', async () => {
    const { support, clock, sent } = setup()
    await support.start({ customer: ana, body: 'My export is empty' })
    sent()
    clock.tick(60_000)
    const closed = await support.close('x1', sam)
    expect(closed.attributes).toMatchObject({
      state: 'closed',
      closedAt: '2026-12-11T09:01:00.000Z',
      waitingOn: null,
    })
    expect(sent()).toEqual([
      'support-inbox support-conversation',
      'support:x1 support-conversation',
      'user:u1 support-conversation',
      'support:x1 support-message',
      'user:u1 support-message',
    ])
    expect((await support.messages('x1'))[1]).toEqual(
      messageOf('x3', sam, '', {
        role: 'system',
        event: 'closed',
        createdAt: '2026-12-11T09:01:00.000Z',
      }),
    )
    expect(await support.close('x1', ana)).toEqual(closed)
    expect(sent()).toEqual([])

    const open = await support.reopen('x1', ana)
    expect(open.attributes).toMatchObject({ state: 'open', closedAt: null, waitingOn: 'agent' })
    expect((await support.messages('x1'))[2]?.attributes).toMatchObject({
      role: 'system',
      event: 'reopened',
      authorName: 'Ana',
    })
    await expect(support.close('x1', ben)).rejects.toMatchObject({ status: 404 })
  })

  it('lets an agent take a conversation, give it to another agent, and give it back', async () => {
    const { support } = setup()
    await support.start({ customer: ana, body: 'Hi' })
    const mine = await support.assign('x1', sam)
    expect(mine.attributes.assigneeName).toBe('Sam')
    expect(mine.relationships.assignee.data).toEqual({ type: 'user', id: 'a1' })
    expect((await support.messages('x1'))[1]?.attributes).toMatchObject({
      role: 'system',
      event: 'assigned',
      authorName: 'Sam',
    })
    const hers = await support.assign('x1', sam, kim)
    expect(hers.relationships.assignee.data).toEqual({ type: 'user', id: 'a2' })
    const none = await support.assign('x1', kim, null)
    expect(none.relationships.assignee.data).toBeNull()
    expect(none.attributes.assigneeName).toBeNull()
    expect(await support.messages('x1')).toHaveLength(3)
    await expect(support.assign('x1', ana)).rejects.toMatchObject({ status: 403 })
    await expect(support.assign('x1', sam, ana)).rejects.toMatchObject({ status: 422 })
  })

  it('sets the count of a side to zero when that side reads', async () => {
    const { support, sent } = setup()
    await support.start({ customer: ana, body: 'Hi' })
    await support.send({ conversationId: 'x1', author: sam, body: 'Hello' })
    await support.send({ conversationId: 'x1', author: sam, body: 'Are you there?' })
    expect((await support.conversation('x1'))?.attributes.customerUnread).toBe(2)
    sent()
    expect((await support.read('x1', ana)).attributes.customerUnread).toBe(0)
    expect(sent()).toHaveLength(3)
    await support.read('x1', ana)
    await support.read('x1', sam)
    expect(sent()).toEqual([])
    await expect(support.read('x1', ben)).rejects.toMatchObject({ status: 404 })
  })

  it('lets only an agent join the rooms of the agents, and no user write to them', async () => {
    const { guards } = setup()
    const rule = guards[0]!
    expect(await rule(sam, 'support-inbox', 'join')).toBe(true)
    expect(await rule(sam, 'support:x1', 'join')).toBe(true)
    expect(await rule(ana, 'support-inbox', 'join')).toBe(false)
    expect(await rule(ana, 'support:x1', 'join')).toBe(false)
    expect(await rule(null, 'support:x1', 'join')).toBe(false)
    expect(await rule(sam, 'support:x1', 'write')).toBe(false)
    expect(await rule(ana, 'note:1', 'join')).toBeUndefined()
    expect(await rule(ana, 'user:u1', 'join')).toBeUndefined()
  })

  it('has no agent until the host gives the rule', async () => {
    const { guards, support } = setup({ isAgent: undefined })
    expect(await guards[0]!(sam, 'support-inbox', 'join')).toBe(false)
    await support.start({ customer: ana, body: 'Hi' })
    await expect(
      support.send({ conversationId: 'x1', author: sam, body: 'Hello' }),
    ).rejects.toMatchObject({ status: 404 })
  })

  it('gives the state to a member that joins later', async () => {
    const { support, snapshot } = setup()
    await support.start({ customer: ana, body: 'One' })
    await support.close('x1', ana)
    await support.start({ customer: ana, body: 'Two' })
    await support.start({ customer: ben, body: 'Three' })
    const ids = (resources: Resource[]) => resources.map(resource => resource.id)
    // The inbox: each conversation, the one with the newest message first.
    expect(ids(await snapshot('support-inbox', sam))).toEqual(['x6', 'x4', 'x1'])
    // The room of a conversation: the conversation, then its messages.
    expect(ids(await snapshot('support:x1', sam))).toEqual(['x1', 'x2', 'x3'])
    // The room of a customer: the newest conversation of the customer, then its messages.
    expect(ids(await snapshot('user:u1', ana))).toEqual(['x4', 'x5'])
    expect(await snapshot('user:u9', { id: 'u9', name: 'New' })).toEqual([])
    expect(await snapshot('user:u1', null)).toEqual([])
    expect(await snapshot('note:1', ana)).toEqual([])
    expect(await snapshot('support:none', sam)).toEqual([])
  })

  it('gives only the last messages of a long conversation', async () => {
    const { support, snapshot } = setup({ history: 2 })
    await support.start({ customer: ana, body: 'One' })
    await support.send({ conversationId: 'x1', author: ana, body: 'Two' })
    await support.send({ conversationId: 'x1', author: ana, body: 'Three' })
    const bodies = (await snapshot('support:x1', sam))
      .slice(1)
      .map(resource => (resource as SupportMessageResource).attributes.body)
    expect(bodies).toEqual(['Two', 'Three'])
  })

  it('tells the host each message of a person, and keeps the message when the host fails', async () => {
    const told: string[] = []
    const errors: unknown[] = []
    const { support } = setup({
      onMessage: (message, conversation) => {
        told.push(`${conversation.id} ${message.attributes.role} ${message.attributes.body}`)
        if (message.attributes.body === 'Bad') throw new Error('mail is down')
      },
      onError: error => errors.push(error),
    })
    await support.start({ customer: ana, body: 'Hi' })
    await support.send({ conversationId: 'x1', author: sam, body: 'Bad' })
    await support.close('x1', sam)
    expect(told).toEqual(['x1 customer Hi', 'x1 agent Bad'])
    expect(errors).toHaveLength(1)
    expect(await support.messages('x1')).toHaveLength(3)
  })

  it('shares the conversations of a store between two servers', async () => {
    const store = new MemorySupportStore()
    const first = setup({ store })
    const second = setup({ store, id: () => 'other' })
    await first.support.start({ customer: ana, body: 'Hi' })
    await second.support.send({ conversationId: 'x1', author: sam, body: 'Hello' })
    expect((await first.support.messages('x1')).map(m => m.id)).toEqual(['x2', 'other'])
  })

  it('removes the guard and the snapshot provider on stop', () => {
    const { support, guards, providers } = setup()
    support.stop()
    expect(guards).toEqual([])
    expect(providers).toEqual([])
  })
})

describe('the HTTP endpoint of supportChat', () => {
  it('starts a conversation for the user of the token', async () => {
    const { post, support } = setup()
    const response = await post('u1', { action: 'start', body: 'My export is empty' })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/vnd.api+json')
    expect(await response.json()).toEqual({
      data: conversationOf('x1'),
      included: [messageOf('x2', ana, 'My export is empty')],
    })
    expect(await support.messages('x1')).toHaveLength(1)
  })

  it('sends, reads, closes and opens for the customer', async () => {
    const { post, support } = setup()
    await post('u1', { action: 'start', body: 'Hi' })
    const sentMessage = await post('u1', { action: 'send', conversationId: 'x1', body: 'More' })
    expect(((await sentMessage.json()) as { data: Resource }).data.id).toBe('x3')
    for (const action of ['read', 'close', 'reopen']) {
      const response = await post('u1', { action, conversationId: 'x1' })
      expect(response.status).toBe(200)
      expect(((await response.json()) as { data: Resource }).data.id).toBe('x1')
    }
    expect((await support.conversation('x1'))?.attributes.state).toBe('open')
  })

  it('lets an agent take a conversation and give it back, but not a customer', async () => {
    const { post } = setup()
    await post('u1', { action: 'start', body: 'Hi' })
    const taken = await post('a1', { action: 'assign', conversationId: 'x1' })
    expect(
      ((await taken.json()) as { data: SupportConversationResource }).data.relationships.assignee
        .data,
    ).toEqual({ type: 'user', id: 'a1' })
    const back = await post('a1', { action: 'assign', conversationId: 'x1', assignee: null })
    expect(
      ((await back.json()) as { data: SupportConversationResource }).data.relationships.assignee
        .data,
    ).toBeNull()
    expect((await post('u1', { action: 'assign', conversationId: 'x1' })).status).toBe(403)
  })

  it('answers 404 to a user that is not in the conversation, with no detail', async () => {
    const { post } = setup()
    await post('u1', { action: 'start', body: 'Hi' })
    for (const action of ['send', 'read', 'close', 'reopen']) {
      const response = await post('u2', { action, conversationId: 'x1', body: 'Hi' })
      expect(response.status).toBe(404)
      expect(await response.json()).toEqual({
        errors: [{ status: '404', title: 'There is no such conversation' }],
      })
    }
  })

  it('refuses a request that is not valid', async () => {
    const { post, support } = setup()
    expect((await post(null, { action: 'start', body: 'Hi' })).status).toBe(401)
    expect((await post('nobody', { action: 'start', body: 'Hi' })).status).toBe(401)
    expect((await post('u1', '{')).status).toBe(400)
    expect((await post('u1', '[]')).status).toBe(400)
    expect((await post('u1', { action: 'erase' })).status).toBe(400)
    expect((await post('u1', { action: 'start' })).status).toBe(400)
    expect((await post('u1', { action: 'start', body: 'Hi', subject: 5 })).status).toBe(400)
    expect((await post('u1', { action: 'send', body: 'Hi' })).status).toBe(400)
    expect((await post('u1', { action: 'send', conversationId: 'x1' })).status).toBe(400)
    expect((await post('u1', { action: 'close' })).status).toBe(400)
    expect((await post('u1', { action: 'start', body: '   ' })).status).toBe(422)
    expect((await post('u1', { action: 'start', body: 'x'.repeat(40_000) })).status).toBe(413)
    const get = await support.fetch(new Request('https://app.test/dovetail/support'))
    expect(get.status).toBe(405)
  })
})

describe('supportChat with OpenTelemetry', () => {
  /** The part of the OpenTelemetry API that the module uses. It keeps each span. */
  function fakeOtel() {
    const spans: { name: string; attributes: Record<string, unknown>; error?: string }[] = []
    const otel: OtelApi = {
      trace: {
        getTracer: () => ({
          startActiveSpan(name, options, _context, run) {
            const span = { name, attributes: { ...options.attributes } as Record<string, unknown> }
            spans.push(span)
            return run({
              setAttribute: (key: string, value: unknown) => void (span.attributes[key] = value),
              recordException: () => undefined,
              setStatus: (status: { message?: string }) =>
                void Object.assign(span, { error: status.message }),
              end: () => undefined,
            } as never)
          },
        }),
      },
      context: { active: () => ({}) },
      propagation: {
        inject: (_context, carrier) => void (carrier['traceparent'] = '00-abc-def-01'),
        extract: () => ({}),
      },
      SpanStatusCode: { ERROR: 2 },
    }
    return { otel, spans }
  }

  it('makes a span for each action with ids only, and puts the trace on the resources', async () => {
    const { otel, spans } = fakeOtel()
    const { support } = setup({ otel })
    const { conversation, message } = await support.start({ customer: ana, body: 'A secret' })
    await support.send({ conversationId: 'x1', author: sam, body: 'Another secret' })
    await expect(support.send({ conversationId: 'x1', author: ben, body: 'Hi' })).rejects.toThrow()
    expect(conversation.attributes.traceparent).toBe('00-abc-def-01')
    expect(message.attributes.traceparent).toBe('00-abc-def-01')
    expect(spans).toEqual([
      {
        name: 'support start',
        attributes: { 'dovetail.support.conversation': 'x1', 'dovetail.support.role': 'customer' },
      },
      {
        name: 'support send',
        attributes: { 'dovetail.support.conversation': 'x1', 'dovetail.support.role': 'agent' },
      },
      {
        name: 'support send',
        attributes: { 'dovetail.support.conversation': 'x1' },
        error: 'There is no such conversation',
      },
    ])
    expect(JSON.stringify(spans)).not.toContain('secret')
  })
})
