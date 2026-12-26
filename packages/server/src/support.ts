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
import { actionEndpoint, answer, refuse } from './action-endpoint'
import type { ActionRequest } from './action-endpoint'
import { MODULE_CLOCK, publishTo, randomId, userName } from './module-tools'
import type { RoomGuard, ServerClock, SnapshotProvider, User } from './options'
import { MemorySupportStore } from './support-store'
import type { SupportStore } from './support-store'
import { inSpan, traceparentOf } from './trace'
import type { OtelApi, OtelSpan } from './trace'

export { MemorySupportStore } from './support-store'
export type { SupportStore } from './support-store'

/** The part of a Dovetail server that the support chat uses. */
export interface SupportServer<U extends User = User> {
  publish(room: string, document: JsonApiDocument): string
  snapshot(provider: SnapshotProvider<U>): () => void
  guard(rule: RoomGuard<U>): () => void
  authenticate(token: string | undefined): Promise<U | null>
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

/** The most bytes of a request body: the longest message in UTF-8, and the rest of the request. */
const MAX_REQUEST = 32 * 1024
/** The most characters of a message on its conversation. */
const EXCERPT = 140
const NOT_FOUND = 'There is no such conversation'

type Role = Exclude<SupportRole, 'system'>

type Span = Pick<OtelSpan, 'setAttribute'>
type SupportRequest<U extends User> = ActionRequest<U, SupportAction>

/** What a message says: the text of a person, or an event of the system. */
interface MessageContent {
  role: SupportRole
  body: string
  event: SupportEvent | null
}
const systemEvent = (event: SupportEvent): MessageContent => ({ role: 'system', body: '', event })

function bodyOf(text: string): string {
  const body = text.trim()
  if (!body) throw new SupportError(422, 'The message is empty')
  if (body.length > SUPPORT_MAX_BODY)
    throw new SupportError(422, `The message has more than ${SUPPORT_MAX_BODY} characters`)
  return body
}

function subjectOf(text = ''): string | null {
  const subject = text.trim()
  if (subject.length > SUPPORT_MAX_SUBJECT)
    throw new SupportError(422, `The subject has more than ${SUPPORT_MAX_SUBJECT} characters`)
  return subject || null
}

/** A new open conversation. `say` counts its first message. */
const newConversation = (
  id: string,
  { customer, subject }: SupportStart,
  given: { customerName: string | null; createdAt: string; traceparent: string | null },
): SupportConversationResource => ({
  type: SUPPORT_CONVERSATION_TYPE,
  id,
  attributes: {
    subject: subjectOf(subject),
    state: 'open',
    customerName: given.customerName,
    assigneeName: null,
    lastMessage: null,
    lastMessageAt: null,
    waitingOn: 'agent',
    customerUnread: 0,
    agentUnread: 0,
    createdAt: given.createdAt,
    closedAt: null,
    traceparent: given.traceparent,
  },
  relationships: {
    customer: { data: { type: 'user', id: customer.id } },
    assignee: { data: null },
  },
})

async function answerStart<U extends User>(
  support: SupportChat<U>,
  { user, fields }: SupportRequest<U>,
): Promise<Response> {
  const { body, subject } = fields
  if (typeof body !== 'string') return refuse(400)
  if (subject !== undefined && typeof subject !== 'string') return refuse(400)
  const started = await support.start({ customer: user, body, subject })
  return answer(200, { data: started.conversation, included: [started.message] })
}

/** The answer of an action on a conversation that is there. */
async function answerChange<U extends User>(
  support: SupportChat<U>,
  { user, fields }: SupportRequest<U>,
  action: Exclude<SupportAction, 'start'>,
): Promise<Response> {
  const { conversationId: id, body, assignee } = fields
  if (typeof id !== 'string' || !id) return refuse(400)
  if (action === 'send') {
    if (typeof body !== 'string') return refuse(400)
    return answer(200, { data: await support.send({ conversationId: id, author: user, body }) })
  }
  if (action !== 'assign') return answer(200, { data: await support[action](id, user) })
  if (assignee === undefined) return answer(200, { data: await support.assign(id, user, user) })
  return assignee === null
    ? answer(200, { data: await support.assign(id, user, null) })
    : refuse(400)
}

async function answerRequest<U extends User>(
  support: SupportChat<U>,
  request: SupportRequest<U>,
): Promise<Response> {
  const { action } = request
  return action === 'start' ? answerStart(support, request) : answerChange(support, request, action)
}

/** The state of a room of the support chat now. Empty for another room. */
async function stateOf(
  store: SupportStore,
  limits: { history: number; inboxSize: number },
  room: string,
  user: User | null,
): Promise<Resource[]> {
  const thread = async (conversation: SupportConversationResource | undefined) =>
    conversation ? [conversation, ...(await store.messages(conversation.id, limits.history))] : []
  if (room === SUPPORT_INBOX_ROOM) return [...(await store.inbox(limits.inboxSize))]
  if (isSupportRoom(room)) return thread(await store.conversation(room.slice('support:'.length)))
  const own = user !== null && isUserRoom(room) && room === userRoom(user.id)
  return own ? thread(await store.latest(user.id)) : []
}

/** The span of an action. It has ids and a role only, and never the text of a message. */
const spanOf = (action: SupportAction, id: string) => ({
  name: `support ${action}`,
  attributes: { 'dovetail.support.conversation': id },
})

/** The rooms of the members of a conversation. The inbox of the agents is one more room. */
const roomsOf = ({ id, relationships }: SupportConversationResource) => [
  supportRoom(id),
  userRoom(relationships.customer.data.id),
]

/** Writes a new message of a person on its conversation: its text, its time and the counts. */
function addToThread(
  { attributes }: SupportConversationResource,
  { role, body, at }: { role: Role; body: string; at: string },
): void {
  attributes.lastMessage = body.length > EXCERPT ? `${body.slice(0, EXCERPT - 1)}…` : body
  attributes.lastMessageAt = at
  if (role === 'customer') {
    attributes.waitingOn = 'agent'
    attributes.agentUnread += 1
    attributes.customerUnread = 0
  } else {
    attributes.waitingOn = 'customer'
    attributes.customerUnread += 1
    attributes.agentUnread = 0
  }
}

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
  const {
    store = new MemorySupportStore(),
    clock = MODULE_CLOCK,
    id: makeId = randomId,
    history = 200,
    inboxSize = 200,
    nameOf = userName,
    otel,
  } = options
  const now = () => new Date(clock.now()).toISOString()
  const isAgent = async (user: U | null) =>
    user !== null && (await options.isAgent?.(user)) === true

  const stopGuard = server.guard(async (user, room, action) =>
    isSupportRoom(room) ? action === 'join' && (await isAgent(user)) : undefined,
  )

  const stopSnapshot = server.snapshot(async (room, user) => {
    const resources = await stateOf(store, { history, inboxSize }, room, user)
    return resources.length ? [{ data: resources }] : null
  })

  const traced = <T>(action: SupportAction, id: string, run: (span: Span) => Promise<T>) =>
    inSpan(otel, spanOf(action, id), run)

  /** The side of a user in a conversation. Null for a user of no side. */
  async function roleOf(conversation: SupportConversationResource, user: U): Promise<Role | null> {
    if (conversation.relationships.customer.data.id === user.id) return 'customer'
    return (await isAgent(user)) ? 'agent' : null
  }

  /** The conversation, and the side of the user in it. A user of no side gets "not found". */
  async function found(
    id: string,
    user: U,
    span: Span,
  ): Promise<{ conversation: SupportConversationResource; role: Role }> {
    const conversation = await store.conversation(id)
    const role = conversation && (await roleOf(conversation, user))
    // One answer for a conversation that is not there and for a user of no side, so a user
    // learns nothing.
    if (!role) throw new SupportError(404, NOT_FOUND)
    span.setAttribute('dovetail.support.role', role)
    return { conversation, role }
  }

  async function putConversation(conversation: SupportConversationResource): Promise<void> {
    await store.saveConversation(conversation)
    publishTo(server, [SUPPORT_INBOX_ROOM, ...roomsOf(conversation)], conversation)
  }

  async function putMessage(
    conversation: SupportConversationResource,
    author: U,
    { role, body, event }: MessageContent,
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
        traceparent: traceparentOf(otel),
      },
      relationships: {
        author: { data: { type: 'user', id: author.id } },
        conversation: { data: { type: SUPPORT_CONVERSATION_TYPE, id: conversation.id } },
      },
    }
    await store.addMessage(message)
    publishTo(server, roomsOf(conversation), message)
    return message
  }

  /** Adds the message of a person: the conversation changes first, then the message goes out. */
  async function say(
    conversation: SupportConversationResource,
    author: U,
    role: Role,
    body: string,
  ): Promise<SupportMessageResource> {
    addToThread(conversation, { role, body, at: now() })
    const { assignee } = conversation.relationships
    // The first agent that answers has the conversation.
    if (role === 'agent' && !assignee.data) {
      assignee.data = { type: 'user', id: author.id }
      conversation.attributes.assigneeName = nameOf(author)
    }
    await putConversation(conversation)
    const message = await putMessage(conversation, author, { role, body, event: null })
    try {
      await options.onMessage?.(message, conversation)
    } catch (error) {
      options.onError?.(error)
    }
    return message
  }

  /** Gives a conversation to an agent, or to no agent. */
  async function giveTo(conversation: SupportConversationResource, to: U | null): Promise<void> {
    const { attributes, relationships } = conversation
    if (relationships.assignee.data?.id === to?.id) return
    relationships.assignee.data = to && { type: 'user', id: to.id }
    attributes.assigneeName = to && nameOf(to)
    await putConversation(conversation)
    if (to) await putMessage(conversation, to, systemEvent('assigned'))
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
      await putMessage(conversation, user, systemEvent(closed ? 'closed' : 'reopened'))
      return conversation
    })

  const support: SupportChat<U> = {
    async start(init) {
      const open = await store.latest(init.customer.id)
      const id = open?.attributes.state === 'open' ? open.id : makeId()
      return traced('start', id, async span => {
        span.setAttribute('dovetail.support.role', 'customer')
        const body = bodyOf(init.body)
        const conversation =
          open?.id === id
            ? open
            : newConversation(id, init, {
                customerName: nameOf(init.customer),
                createdAt: now(),
                traceparent: traceparentOf(otel),
              })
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
        await giveTo(conversation, to)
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

    fetch: actionEndpoint(
      server,
      { actions: SUPPORT_ACTIONS, most: MAX_REQUEST, refusal: SupportError },
      request => answerRequest(support, request),
    ),

    stop() {
      stopGuard()
      stopSnapshot()
    },
  }
  return support
}
