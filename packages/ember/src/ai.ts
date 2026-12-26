// Streamed AI responses: the text that a model writes, live, with tracked state. A server sends
// each response (`aiResponses` of `@dovetail-ts/server`, or the responses of the Rails or Django
// server) as an `ai-response` resource in the store feed. This reads the feed of its rooms, puts
// the pieces of text together, and asks the server with an HTTP request to stop a response.
import { tracked } from '@glimmer/tracking'
import type { Connection } from '@dovetail-ts/core'
import {
  AI_RESPONSE_TYPE,
  isAiFinished,
  isAiResponse,
  mergeAiResponse,
} from '@dovetail-ts/protocol'
import type { AiResponseResource, Resource, StoreOp } from '@dovetail-ts/protocol'
import { resourcesOf } from './-private/feed.ts'
import { errorText, postAction } from './-private/request.ts'

export interface LiveAiResponsesOptions {
  /** The URL of the AI endpoint of the server, as `/dovetail/ai`. `cancel` needs it. */
  url?: string
  /** Sends the HTTP requests. The default is the global `fetch`. */
  fetch?: (url: string, init?: RequestInit) => Promise<Response>
  /** The token of the user. It goes in `Authorization: Bearer <token>`. */
  getToken?: () => string | undefined | Promise<string | undefined>
}

/** The most messages of one response that wait for an earlier message. */
const MAX_EARLY = 256

const oldestFirst = (a: AiResponseResource, b: AiResponseResource) =>
  a.attributes.startedAt.localeCompare(b.attributes.startedAt) || a.id.localeCompare(b.id)

/** The response with the message after it, or null when that message is not in `early`. */
function after(
  current: AiResponseResource,
  early: ReadonlyMap<number, AiResponseResource>,
): AiResponseResource | null {
  const next = early.get(current.attributes.seq + 1)
  return next ? mergeAiResponse(current, next) : null
}

/** The AI responses of rooms, live. `dovetail.aiResponses(owner, rooms)` of the service makes one. */
export class LiveAiResponses {
  /** The responses of the rooms, each with its whole text until now, the oldest first. */
  @tracked responses: readonly AiResponseResource[] = []
  /** The message of the last cancel request that failed, or null. */
  @tracked error: string | null = null

  readonly #options: LiveAiResponsesOptions
  #latest = new Map<string, AiResponseResource>()
  /** The messages that came before an earlier one, by the id of the response and by `seq`. */
  #early = new Map<string, Map<number, AiResponseResource>>()
  /** The ids of the responses of each room. */
  #rooms = new Map<string, Set<string>>()
  #finishes = new Set<(response: AiResponseResource) => void>()
  #stops: (() => void)[] = []
  #destroyed = false

  constructor(
    connection: Connection,
    rooms: string | readonly string[],
    options: LiveAiResponsesOptions = {},
  ) {
    this.#options = options
    for (const room of typeof rooms === 'string' ? [rooms] : rooms) {
      const ids = new Set<string>()
      this.#rooms.set(room, ids)
      this.#stops.push(
        connection.onFeed(room, message => {
          for (const op of message.ops) this.#receive(ids, op)
          this.#publish()
        }),
        // A reset join: the server sends the responses of the room again, so the old ones go.
        connection.onReset(room, () => {
          for (const id of [...ids]) this.#forget(ids, id)
          this.#publish()
        }),
        connection.retain(room),
      )
    }
  }

  /** The responses that a model writes now. */
  get streaming(): readonly AiResponseResource[] {
    return this.responses.filter(response => !isAiFinished(response.attributes.state))
  }

  /** True when `cancel` can ask the server: the configuration has the URL of the endpoint. */
  get canCancel(): boolean {
    return this.#options.url !== undefined
  }

  /** The response with this id. */
  get(id: string): AiResponseResource | undefined {
    return this.responses.find(response => response.id === id)
  }

  /**
   * Calls `listener` when a response that was in work here is done, fails or is cancelled. It
   * does not call it for a response that was finished when this joined. Returns a function
   * that stops it.
   */
  onFinish(listener: (response: AiResponseResource) => void): () => void {
    this.#finishes.add(listener)
    return () => this.#finishes.delete(listener)
  }

  /**
   * Asks the server to stop a response. The server lets the user that asked for the response
   * stop it. Gives false when the request failed: `error` has the message. Give it as
   * `@onCancel` of `<Dovetail::AiResponse>`: `{{fn responses.cancel response.id}}`.
   */
  cancel = async (id: string): Promise<boolean> => {
    const { url } = this.#options
    if (url === undefined) {
      this.error = 'Dovetail: set `ai.url` in configure() before cancel().'
      return false
    }
    try {
      const answer = await postAction(url, this.#options, { action: 'cancel', id })
      this.error = null
      // The feed sends the end too. This shows it when the feed is late.
      this.#takeLate(id, answer?.data)
      return true
    } catch (error) {
      this.error = errorText(error)
      return false
    }
  }

  /** Takes a response off this list. The server keeps it, and a later message shows it again. */
  dismiss = (id: string): void => {
    for (const ids of this.#rooms.values()) ids.delete(id)
    this.#latest.delete(id)
    this.#early.delete(id)
    this.#publish()
  }

  /** Leaves the rooms and stops. */
  destroy(): void {
    this.#destroyed = true
    for (const stop of this.#stops.splice(0)) stop()
    this.#finishes.clear()
  }

  #receive(ids: Set<string>, op: StoreOp): void {
    if (op.op === 'delete') {
      if (op.ref.type === AI_RESPONSE_TYPE) this.#forget(ids, op.ref.id)
      return
    }
    for (const resource of resourcesOf(op.document.data))
      if (this.#take(resource)) ids.add(resource.id)
  }

  /** Takes the answer of a request, when the response is still here. */
  #takeLate(id: string, resource: Resource | null | undefined): void {
    if (!resource || this.#destroyed || !this.#latest.has(id)) return
    if (this.#take(resource)) this.#publish()
  }

  /** Puts a message of the feed into its response. False for a resource that is not a response. */
  #take(resource: Resource): boolean {
    if (!isAiResponse(resource)) return false
    const before = this.#latest.get(resource.id)
    const merged = mergeAiResponse(before, resource)
    if (merged === null) this.#keepEarly(resource)
    else this.#show(before, this.#addEarly(merged))
    return true
  }

  /** A message can come before an earlier one on a transport that does not keep the order. */
  #keepEarly(message: AiResponseResource): void {
    const early = this.#early.get(message.id) ?? new Map<number, AiResponseResource>()
    if (early.size < MAX_EARLY) early.set(message.attributes.seq, message)
    this.#early.set(message.id, early)
  }

  /** Adds the messages that waited for this one, and forgets the messages that have no use now. */
  #addEarly(response: AiResponseResource): AiResponseResource {
    const early = this.#early.get(response.id)
    if (!early) return response
    let current = response
    for (let next = after(current, early); next; next = after(current, early)) current = next
    for (const seq of [...early.keys()]) if (seq <= current.attributes.seq) early.delete(seq)
    if (early.size === 0 || isAiFinished(current.attributes.state)) this.#early.delete(response.id)
    return current
  }

  #show(before: AiResponseResource | undefined, current: AiResponseResource): void {
    this.#latest.set(current.id, current)
    if (before && !isAiFinished(before.attributes.state) && isAiFinished(current.attributes.state))
      for (const listener of [...this.#finishes]) listener(current)
  }

  /** Removes a response from a room, and from the list when no other room has it. */
  #forget(ids: Set<string>, id: string): void {
    ids.delete(id)
    for (const other of this.#rooms.values()) if (other.has(id)) return
    this.#latest.delete(id)
    this.#early.delete(id)
  }

  #publish(): void {
    this.responses = [...this.#latest.values()].sort(oldestFirst)
  }
}
