// The data of the support chat stories and render tests: a live in-page server with a support
// desk, the chat of a customer and the inbox of an agent.
import { Connection } from '@dovetail-ts/core'
import { LiveSupport, LiveSupportInbox } from '@dovetail-ts/ember'
import { inPageServer, supportChat } from '@dovetail-ts/server/browser'

export interface SupportPerson {
  id: string
  name: string
  agent?: boolean
}

export const ANA: SupportPerson = { id: 'u1', name: 'Ana Lima' }
export const BEN: SupportPerson = { id: 'u2', name: 'Ben Okafor' }
export const CY: SupportPerson = { id: 'u3', name: 'Cy Tran' }
export const SAM: SupportPerson = { id: 'a1', name: 'Sam Reyes', agent: true }

const BY_ID = new Map([ANA, BEN, CY, SAM].map(person => [person.id, person]))

/** A fixed time for the stories, so each render shows the same text. */
export const formatTime = (iso: string): string => iso.slice(0, 16).replace('T', ' ')
export const formatMessageTime = (iso: string): string => iso.slice(11, 16)

/**
 * An in-page server with a support desk. `customer(person)` gives the chat of a customer, and
 * `inbox` is the inbox of the agent Sam. The token of a user is the id. The HTTP requests go
 * to the support endpoint in the page.
 */
export class SupportDemo {
  #time = Date.parse('2026-12-11T09:00:00Z')
  #next = 1
  readonly page = inPageServer<SupportPerson>({
    authenticate: token => (token ? (BY_ID.get(token) ?? null) : null),
    authorize: () => true,
  })
  readonly server = supportChat(this.page.server, {
    isAgent: user => user.agent === true,
    // Each message is one minute after the one before it.
    clock: { now: () => (this.#time += 60_000) },
    id: () => `s${this.#next++}`,
  })
  readonly #connections: Connection[] = []
  readonly #chats: LiveSupport[] = []
  /** The requests of the support endpoint: give it to the service as `support.fetch`. */
  fetch = (url: string, init?: RequestInit): Promise<Response> =>
    this.server.fetch(new Request(new URL(url, 'https://demo.test'), init))
  readonly ana = this.customer(ANA)
  readonly inbox = new LiveSupportInbox(this.#connect(SAM.id), this.#options(SAM.id))

  constructor() {
    // The state of a connection is tracked, so it connects after the render that made it.
    void Promise.resolve().then(() => this.#connections.forEach(c => c.connect()))
  }

  /** The chat of a customer. */
  customer(person: SupportPerson): LiveSupport {
    const chat = new LiveSupport(this.#connect(person.id), this.#options(person.id))
    this.#chats.push(chat)
    return chat
  }

  /** A conversation of Ana that Sam answered. Gives its id. */
  async seed(): Promise<string> {
    const { conversation } = await this.server.start({
      customer: ANA,
      body: 'My export of the orders is empty. The file has only the header.',
      subject: 'Empty export',
    })
    await this.server.send({
      conversationId: conversation.id,
      author: SAM,
      body: 'Sorry about that. Which date range did you choose?',
    })
    await this.server.send({
      conversationId: conversation.id,
      author: ANA,
      body: 'From 1 December to 10 December.',
    })
    return conversation.id
  }

  /** The conversation of Ana, and conversations of two more customers: one new, one closed. */
  async seedInbox(): Promise<string> {
    const id = await this.seed()
    const closed = await this.server.start({ customer: CY, body: 'How do I change my email?' })
    await this.server.send({
      conversationId: closed.conversation.id,
      author: SAM,
      body: 'Open Settings, then Account. The field is at the top.',
    })
    await this.server.close(closed.conversation.id, CY)
    await this.server.start({
      customer: BEN,
      body: 'The invoice of November has the wrong address.',
    })
    await this.server.send({
      conversationId: (await this.server.start({ customer: BEN, body: 'Can you correct it?' }))
        .conversation.id,
      author: BEN,
      body: 'The address is 12 Mill Road.',
    })
    return id
  }

  #options(userId: string) {
    return { url: '/dovetail/support', userId, getToken: () => userId, fetch: this.fetch }
  }

  #connect(userId: string): Connection {
    const connection = new Connection({
      transport: () => this.page.connect(),
      getToken: () => userId,
    })
    this.#connections.push(connection)
    return connection
  }

  stop(): void {
    for (const chat of this.#chats) chat.destroy()
    this.inbox.destroy()
    this.server.stop()
    for (const connection of this.#connections) connection.close()
  }
}
