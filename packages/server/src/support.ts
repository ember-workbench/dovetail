// Support chat: a customer talks with the support agents of the app. A conversation and its
// messages are resources in the store feed, so they work on each transport. The customer reads
// them in the own per-user room, and the agents read them in rooms that only an agent can join.
// A client writes with an HTTP request (`fetch`).
import {
  SUPPORT_ACTIONS,
  SUPPORT_CONVERSATION_TYPE,
  SUPPORT_INBOX_ROOM,
  SUPPORT_MAX_BODY,
  SUPPORT_MAX_SUBJECT,
  SUPPORT_MESSAGE_TYPE,
  isSupportRoom,
  isUserRoom,
  supportRoom,
  userRoom,
} from '@dovetail-ts/protocol'
import type {
  JsonApiDocument,
  Resource,
  SupportAction,
  SupportConversationResource,
  SupportEvent,
  SupportMessageResource,
  SupportRole,
} from '@dovetail-ts/protocol'
import type { OtelApi, OtelSpan } from './jobs'
import type { RoomGuard, ServerClock, SnapshotProvider, User } from './server'

/** The part of a Dovetail server that the support chat uses. */
export interface SupportServer<U extends User = User> {
  publish(room: string, document: JsonApiDocument): string
  snapshot(provider: SnapshotProvider<U>): () => void
  guard(rule: RoomGuard<U>): () => void
  authenticate(token: string | undefined): Promise<U | null>
}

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

/** A request that the support chat refuses. `status` is the HTTP status of the answer. */
export class SupportError extends Error {
  constructor(
    readonly status: 403 | 404 | 422,
    message: string,
  ) {
    super(message)
    this.name = 'SupportError'
  }
}

export interface SupportChatOptions<U extends User = User> {
  store?: SupportStore
  clock?: Pick<ServerClock, 'now'>
  /** Makes the id of a conversation and of a message. Default `crypto.randomUUID()`. */
  id?: () => string
  /**
   * True for a user that is a support agent. An agent reads and answers each conversation.
   * Default: no user is an agent.
   */
  isAgent?: ((user: U) => boolean | Promise<boolean>) | undefined
  /** The name of a user, for a person. Default: the `name` of the user, when it is a string. */
  nameOf?(user: U): string | null
  /**
   * Gets each message of a customer or of an agent after it is stored, as to send an email to
   * a customer that is away. An error of it goes to `onError`, and the message stays.
   */
  onMessage?(message: SupportMessageResource, conversation: SupportConversationResource): unknown
  onError?(error: unknown): void
  /** The most messages that a member that joins gets for one conversation. Default 200. */
  history?: number
  /** The most conversations that an agent that joins the inbox gets. Default 200. */
  inboxSize?: number
  /** `import * as otel from '@opentelemetry/api'`: a span for each action, and the trace on the resources. */
  otel?: OtelApi
}

export interface SupportStart<U extends User = User> {
  customer: U
  body: string
  subject?: string
}

export interface SupportSend<U extends User = User> {
  conversationId: string
  /** The customer of the conversation, or an agent. */
  author: U
  body: string
}

export interface SupportChat<U extends User = User> {
  /**
   * Starts a conversation of a customer with its first message. When the customer has an open
   * conversation, the message goes into that one.
   */
  start(init: SupportStart<U>): Promise<{
    conversation: SupportConversationResource
    message: SupportMessageResource
  }>
  /** Adds a message of the customer or of an agent to an open conversation. */
  send(init: SupportSend<U>): Promise<SupportMessageResource>
  /** Closes a conversation. The customer can, and each agent. */
  close(id: string, user: U): Promise<SupportConversationResource>
  /** Opens a closed conversation again. */
  reopen(id: string, user: U): Promise<SupportConversationResource>
  /**
   * Gives a conversation to an agent: to `agent` itself, to another agent, or to no agent
   * (`null`). Only an agent can.
   */
  assign(id: string, agent: U, assignee?: U | null): Promise<SupportConversationResource>
  /** The user read the conversation: the count of the side of the user becomes 0. */
  read(id: string, user: U): Promise<SupportConversationResource>
  conversation(id: string): Promise<SupportConversationResource | undefined>
  /** The last messages of a conversation, the oldest first. */
  messages(id: string): Promise<readonly SupportMessageResource[]>
  /**
   * The HTTP endpoint: `POST` with `{ "action", ... }` and `Authorization: Bearer <token>`.
   * `start` takes `body` and the optional `subject`. `send` takes `conversationId` and `body`.
   * `close`, `reopen`, `read` and `assign` take `conversationId`; `assign` gives the
   * conversation to the agent that asks, or to no agent with `"assignee": null`. Mount it in
   * your HTTP server.
   */
  fetch(request: Request): Promise<Response>
  /** Removes the room guard and the snapshot provider. */
  stop(): void
}

const JSON_API = { 'content-type': 'application/vnd.api+json' }
/** The most bytes of a request body: the longest message in UTF-8, and the rest of the request. */
const MAX_REQUEST = 32 * 1024
/** The most characters of a message on its conversation. */
const EXCERPT = 140
const NOT_FOUND = 'There is no such conversation'
const TITLES: Record<number, string> = {
  400: 'Bad request',
  401: 'Unauthorized',
  405: 'Method not allowed',
  413: 'Content too large',
}

const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: JSON_API })
const refuse = (status: number, title = TITLES[status]) =>
  answer(status, { errors: [{ status: String(status), title }] })

type Role = Exclude<SupportRole, 'system'>

/**
 * Support chat on a Dovetail server.
 *
 *     const support = supportChat(server, { isAgent: user => user.staff })
 *     app.post('/dovetail/support', c => support.fetch(c.req.raw))
 */
export function supportChat<U extends User = User>(
  server: SupportServer<U>,
  options: SupportChatOptions<U> = {},
): SupportChat<U> {
  const store = options.store ?? new MemorySupportStore()
  const clock = options.clock ?? { now: () => Date.now() }
  const makeId = options.id ?? (() => crypto.randomUUID())
  const history = options.history ?? 200
  const inboxSize = options.inboxSize ?? 200
  const { otel } = options
  const nameOf =
    options.nameOf ??
    ((user: U) => {
      const name = (user as { name?: unknown }).name
      return typeof name === 'string' ? name : null
    })
  const now = () => new Date(clock.now()).toISOString()
  const isAgent = async (user: U | null) =>
    user !== null && (await options.isAgent?.(user)) === true

  const stopGuard = server.guard(async (user, room, action) =>
    isSupportRoom(room) ? action === 'join' && (await isAgent(user)) : undefined,
  )

  const stopSnapshot = server.snapshot(async (room, user) => {
    let resources: Resource[] = []
    if (room === SUPPORT_INBOX_ROOM) {
      resources = [...(await store.inbox(inboxSize))]
    } else if (isSupportRoom(room)) {
      const conversation = await store.conversation(room.slice('support:'.length))
      if (conversation)
        resources = [conversation, ...(await store.messages(conversation.id, history))]
    } else if (user !== null && isUserRoom(room) && room === userRoom(user.id)) {
      const conversation = await store.latest(user.id)
      if (conversation)
        resources = [conversation, ...(await store.messages(conversation.id, history))]
    }
    return resources.length ? [{ data: resources }] : null
  })

  function traceparent(): string | null {
    if (!otel) return null
    const carrier: Record<string, string> = {}
    otel.propagation.inject(otel.context.active() as never, carrier)
    return carrier['traceparent'] ?? null
  }

  /** Runs an action in a span. A span has ids and a role only, and never the text of a message. */
  async function traced<T>(
    action: SupportAction,
    id: string,
    run: (span: Pick<OtelSpan, 'setAttribute'>) => Promise<T>,
  ): Promise<T> {
    if (!otel) return run({ setAttribute: () => undefined })
    return otel.trace
      .getTracer('@dovetail-ts/server')
      .startActiveSpan(
        `support ${action}`,
        { attributes: { 'dovetail.support.conversation': id } },
        otel.context.active() as never,
        async span => {
          try {
            return await run(span)
          } catch (error) {
            const known = error instanceof Error ? error : new Error(String(error))
            span.recordException(known)
            span.setStatus({ code: otel.SpanStatusCode.ERROR, message: known.message })
            throw error
          } finally {
            span.end()
          }
        },
      )
  }

  function bodyOf(text: string): string {
    const body = text.trim()
    if (!body) throw new SupportError(422, 'The message is empty')
    if (body.length > SUPPORT_MAX_BODY)
      throw new SupportError(422, `The message has more than ${SUPPORT_MAX_BODY} characters`)
    return body
  }

  function subjectOf(text: string | undefined): string | null {
    const subject = text?.trim() ?? ''
    if (subject.length > SUPPORT_MAX_SUBJECT)
      throw new SupportError(422, `The subject has more than ${SUPPORT_MAX_SUBJECT} characters`)
    return subject || null
  }

  /** The conversation, and the side of the user in it. A user of no side gets "not found". */
  async function found(
    id: string,
    user: U,
    span: Pick<OtelSpan, 'setAttribute'>,
  ): Promise<{ conversation: SupportConversationResource; role: Role }> {
    const conversation = await store.conversation(id)
    if (!conversation) throw new SupportError(404, NOT_FOUND)
    const role: Role | null =
      conversation.relationships.customer.data.id === user.id
        ? 'customer'
        : (await isAgent(user))
          ? 'agent'
          : null
    // The same answer as for a conversation that is not there, so a user learns nothing.
    if (!role) throw new SupportError(404, NOT_FOUND)
    span.setAttribute('dovetail.support.role', role)
    return { conversation, role }
  }

  async function putConversation(conversation: SupportConversationResource): Promise<void> {
    await store.saveConversation(conversation)
    const customer = conversation.relationships.customer.data.id
    for (const room of [SUPPORT_INBOX_ROOM, supportRoom(conversation.id), userRoom(customer)])
      server.publish(room, { data: structuredClone(conversation) })
  }

  async function putMessage(
    conversation: SupportConversationResource,
    author: U,
    role: SupportRole,
    body: string,
    event: SupportEvent | null = null,
  ): Promise<SupportMessageResource> {
    const message: SupportMessageResource = {
      type: SUPPORT_MESSAGE_TYPE,
      id: makeId(),
      attributes: {
        body,
        role,
        event,
        authorName: nameOf(author),
        createdAt: now(),
        traceparent: traceparent(),
      },
      relationships: {
        author: { data: { type: 'user', id: author.id } },
        conversation: { data: { type: SUPPORT_CONVERSATION_TYPE, id: conversation.id } },
      },
    }
    await store.addMessage(message)
    const customer = conversation.relationships.customer.data.id
    for (const room of [supportRoom(conversation.id), userRoom(customer)])
      server.publish(room, { data: structuredClone(message) })
    return message
  }

  /** Adds the message of a person: the conversation changes first, then the message goes out. */
  async function say(
    conversation: SupportConversationResource,
    author: U,
    role: Role,
    body: string,
  ): Promise<SupportMessageResource> {
    const attributes = conversation.attributes
    attributes.lastMessage = body.length > EXCERPT ? `${body.slice(0, EXCERPT - 1)}…` : body
    attributes.lastMessageAt = now()
    if (role === 'customer') {
      attributes.waitingOn = 'agent'
      attributes.agentUnread += 1
      attributes.customerUnread = 0
    } else {
      attributes.waitingOn = 'customer'
      attributes.customerUnread += 1
      attributes.agentUnread = 0
      // The first agent that answers has the conversation.
      if (!conversation.relationships.assignee.data) {
        conversation.relationships.assignee.data = { type: 'user', id: author.id }
        attributes.assigneeName = nameOf(author)
      }
    }
    await putConversation(conversation)
    const message = await putMessage(conversation, author, role, body)
    try {
      await options.onMessage?.(message, conversation)
    } catch (error) {
      options.onError?.(error)
    }
    return message
  }

  const setState = (action: 'close' | 'reopen', id: string, user: U) =>
    traced(action, id, async span => {
      const { conversation } = await found(id, user, span)
      const closed = action === 'close'
      if ((conversation.attributes.state === 'closed') === closed) return conversation
      conversation.attributes.state = closed ? 'closed' : 'open'
      conversation.attributes.closedAt = closed ? now() : null
      conversation.attributes.waitingOn = closed ? null : 'agent'
      await putConversation(conversation)
      await putMessage(conversation, user, 'system', '', closed ? 'closed' : 'reopened')
      return conversation
    })

  const support: SupportChat<U> = {
    async start(init) {
      const open = await store.latest(init.customer.id)
      const id = open?.attributes.state === 'open' ? open.id : makeId()
      return traced('start', id, async span => {
        span.setAttribute('dovetail.support.role', 'customer')
        const body = bodyOf(init.body)
        const conversation: SupportConversationResource =
          open?.id === id
            ? open
            : {
                type: SUPPORT_CONVERSATION_TYPE,
                id,
                attributes: {
                  subject: subjectOf(init.subject),
                  state: 'open',
                  customerName: nameOf(init.customer),
                  assigneeName: null,
                  lastMessage: null,
                  lastMessageAt: null,
                  waitingOn: 'agent',
                  customerUnread: 0,
                  agentUnread: 0,
                  createdAt: now(),
                  closedAt: null,
                  traceparent: traceparent(),
                },
                relationships: {
                  customer: { data: { type: 'user', id: init.customer.id } },
                  assignee: { data: null },
                },
              }
        const message = await say(conversation, init.customer, 'customer', body)
        return { conversation, message }
      })
    },

    send: init =>
      traced('send', init.conversationId, async span => {
        const { conversation, role } = await found(init.conversationId, init.author, span)
        if (conversation.attributes.state === 'closed')
          throw new SupportError(422, 'The conversation is closed')
        return say(conversation, init.author, role, bodyOf(init.body))
      }),

    close: (id, user) => setState('close', id, user),
    reopen: (id, user) => setState('reopen', id, user),

    assign: (id, agent, assignee) =>
      traced('assign', id, async span => {
        const { conversation, role } = await found(id, agent, span)
        if (role !== 'agent') throw new SupportError(403, 'Only an agent can do this')
        const to = assignee === undefined ? agent : assignee
        if (to !== null && !(await isAgent(to)))
          throw new SupportError(422, 'The user is not an agent')
        if ((conversation.relationships.assignee.data?.id ?? null) === (to?.id ?? null))
          return conversation
        conversation.relationships.assignee.data = to ? { type: 'user', id: to.id } : null
        conversation.attributes.assigneeName = to ? nameOf(to) : null
        await putConversation(conversation)
        if (to) await putMessage(conversation, to, 'system', '', 'assigned')
        return conversation
      }),

    read: (id, user) =>
      traced('read', id, async span => {
        const { conversation, role } = await found(id, user, span)
        const count = role === 'customer' ? 'customerUnread' : 'agentUnread'
        if (conversation.attributes[count] === 0) return conversation
        conversation.attributes[count] = 0
        await putConversation(conversation)
        return conversation
      }),

    async conversation(id) {
      return store.conversation(id)
    },

    async messages(id) {
      return store.messages(id, history)
    },

    async fetch(request) {
      if (request.method !== 'POST') return refuse(405)
      const header = request.headers.get('authorization') ?? ''
      const user = await server.authenticate(
        header.startsWith('Bearer ') ? header.slice(7) : undefined,
      )
      if (!user) return refuse(401)
      const text = await request.text()
      if (text.length > MAX_REQUEST) return refuse(413)
      let asked: Record<string, unknown>
      try {
        const parsed: unknown = JSON.parse(text)
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
          return refuse(400)
        asked = parsed as Record<string, unknown>
      } catch {
        return refuse(400)
      }
      const action = asked['action'] as SupportAction
      if (!SUPPORT_ACTIONS.includes(action)) return refuse(400)
      const { conversationId, body, subject, assignee } = asked
      try {
        if (action === 'start') {
          if (typeof body !== 'string') return refuse(400)
          if (subject !== undefined && typeof subject !== 'string') return refuse(400)
          const started = await support.start({
            customer: user,
            body,
            ...(subject === undefined ? {} : { subject }),
          })
          return answer(200, { data: started.conversation, included: [started.message] })
        }
        if (typeof conversationId !== 'string' || !conversationId) return refuse(400)
        if (action === 'send') {
          if (typeof body !== 'string') return refuse(400)
          return answer(200, {
            data: await support.send({ conversationId, author: user, body }),
          })
        }
        if (action === 'assign') {
          if (assignee !== undefined && assignee !== null) return refuse(400)
          const changed = await support.assign(
            conversationId,
            user,
            assignee === null ? null : user,
          )
          return answer(200, { data: changed })
        }
        return answer(200, { data: await support[action](conversationId, user) })
      } catch (error) {
        if (error instanceof SupportError) return refuse(error.status, error.message)
        throw error
      }
    },

    stop() {
      stopGuard()
      stopSnapshot()
    },
  }
  return support
}
