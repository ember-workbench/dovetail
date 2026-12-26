// Streamed AI responses: a server sends the text of a model to the members of a room, as it
// comes. A response is an `ai-response` resource in the store feed, so it needs no new message
// and works on each transport. The module does not call a model: your code reads the stream of
// your provider, and gives each piece of text to the response.
import { AI_RESPONSE_ACTIONS, AI_RESPONSE_TYPE, aiRoom, isAiFinished } from '@dovetail-ts/protocol'
import type {
  AiResponseAction,
  AiResponseResource,
  AiResponseState,
  AiUsage,
  JsonApiDocument,
  JsonValue,
} from '@dovetail-ts/protocol'
import { actionEndpoint, answer, refuse } from './action-endpoint'
import type { ActionRequest } from './action-endpoint'
import { MODULE_CLOCK, callStore, messageOf, publishTo, randomId, roomsOf } from './module-tools'
import type { ServerClock, SnapshotProvider, User } from './options'
import { inSpan, traceparentOf } from './trace'
import type { OtelApi, OtelSpan } from './trace'

/** The part of a Dovetail server that the responses use. */
export interface AiServer<U extends User = User> {
  publish(room: string, document: JsonApiDocument): string
  snapshot(provider: SnapshotProvider<U>): () => void
  authenticate(token: string | undefined): Promise<U | null>
}

/** A response in a store: the resource with its whole text, its rooms, and when the store drops it. */
export interface StoredAiResponse {
  response: AiResponseResource
  rooms: readonly string[]
  /** Milliseconds since the epoch. Null while the model writes. */
  expiresAt: number | null
}

/**
 * Keeps the responses for the members that join later, and the cancel requests. With more than
 * one process, give each process a store that the processes share. Each method can give a
 * promise.
 */
export interface AiStore {
  save(entry: StoredAiResponse): void | Promise<void>
  load(id: string): StoredAiResponse | undefined | Promise<StoredAiResponse | undefined>
  /** The responses of a room that are not expired at `now`, the oldest first. */
  list(
    room: string,
    now: number,
  ): readonly AiResponseResource[] | Promise<readonly AiResponseResource[]>
  /** Keeps a cancel request for the process that writes the response. */
  cancel(id: string): void | Promise<void>
  /** True when a process asked to cancel the response. */
  cancelled(id: string): boolean | Promise<boolean>
}

/** The responses in the memory of one process. For one process, and for tests. */
export class MemoryAiStore implements AiStore {
  readonly #responses = new Map<string, StoredAiResponse>()
  readonly #cancelled = new Set<string>()

  save(entry: StoredAiResponse): void {
    this.#responses.set(entry.response.id, structuredClone(entry))
  }

  load(id: string): StoredAiResponse | undefined {
    const entry = this.#responses.get(id)
    return entry && structuredClone(entry)
  }

  list(room: string, now: number): AiResponseResource[] {
    const found: AiResponseResource[] = []
    for (const [id, entry] of this.#responses) {
      if (entry.expiresAt !== null && entry.expiresAt <= now) {
        this.#responses.delete(id)
        this.#cancelled.delete(id)
      } else if (entry.rooms.includes(room)) found.push(structuredClone(entry.response))
    }
    return found
  }

  cancel(id: string): void {
    this.#cancelled.add(id)
  }

  cancelled(id: string): boolean {
    return this.#cancelled.has(id)
  }
}

export interface AiResponsesOptions<U extends User = User> {
  /**
   * The shortest time between two messages with new text of one response, in milliseconds. The
   * start and the end go out at once. Default 50.
   */
  throttleMs?: number
  /** The time that a finished response stays for a member that joins later. Default 5 minutes. */
  keepMs?: number
  /** The most characters of a response. A longer one stops with `max_length`. Default 1000000. */
  maxLength?: number
  store?: AiStore
  clock?: ServerClock
  /** Makes the id of a response that has none. Default `crypto.randomUUID()`. */
  id?: () => string
  /**
   * True when `user` can stop a response that another user asked for. The user that asked can
   * always stop it. Default: no other user can.
   */
  canCancel?(user: U, response: AiResponseResource): boolean | Promise<boolean>
  /** The provider of the model, for the span: `anthropic`, `openai` and more. */
  provider?: string
  /** `import * as otel from '@opentelemetry/api'`: a span for each `stream`, and the trace on the response. */
  otel?: OtelApi
  /** Gets an error of the store. */
  onError?: (error: unknown) => void
}

export interface AiResponseInit {
  id?: string
  /** The rooms that get the response. Default: the room of the response, `ai:<id>`. */
  rooms?: string | readonly string[]
  /** The model that writes, as your app names it. Each member of the room reads it. */
  model?: string
  /** The user that asked. That user can stop the response. */
  requester?: { id: string } | null
  /** Data of your app, as the id of a conversation. Each member of the room reads it. */
  metadata?: Record<string, JsonValue>
  /** The W3C trace context of the code that asked. Default: the active context. */
  traceparent?: string
}

/** How a response ended, as the provider says it. */
export interface AiResponseEnd {
  stopReason?: string
  usage?: Partial<AiUsage>
}

export interface AiResponseHandle {
  readonly id: string
  /** The response as it is now, with its whole text. */
  readonly resource: AiResponseResource
  /** Aborts when the response is cancelled or too long. Give it to the call of your provider. */
  readonly signal: AbortSignal
  /** Adds text to the response. */
  append(text: string): void
  /** The model is done. */
  finish(end?: AiResponseEnd): void
  fail(error: unknown): void
  cancel(): void
}

/** The work of `stream`: an async iterable of text, or the end of the response, or nothing. */
export type AiWork =
  | AsyncIterable<string>
  | AiResponseEnd
  | void
  | Promise<AsyncIterable<string> | AiResponseEnd | void>

export interface AiResponses {
  /** Starts a response and publishes it. Your code calls `append`, and then `finish` or `fail`. */
  start(init?: AiResponseInit): AiResponseHandle
  /**
   * Runs the work of a response: it starts the response, gives it to `work`, and finishes it.
   * `work` gives an async iterable of text, or it calls `response.append` itself. The response
   * fails when `work` throws, and the error goes on. A cancel ends the work with no error.
   */
  stream(
    init: AiResponseInit,
    work: (response: AiResponseHandle) => AiWork,
  ): Promise<AiResponseResource>
  /**
   * Stops a response. In the process that writes it, it stops at once. From another process, it
   * stops at the next message of the response. False when there is no such response in work.
   */
  cancel(id: string): Promise<boolean>
  /** A response, with its whole text until now. */
  get(id: string): Promise<AiResponseResource | undefined>
  /**
   * The HTTP endpoint: `POST` with `{ "action": "cancel", "id" }` and
   * `Authorization: Bearer <token>`. Mount it in your HTTP server.
   */
  fetch(request: Request): Promise<Response>
  /** Removes the snapshot provider and stops the timers. */
  stop(): void
}

const MAX_BODY = 4096

const isIterable = (value: unknown): value is AsyncIterable<string> =>
  typeof value === 'object' && value !== null && Symbol.asyncIterator in value

/** A response with no text. */
const newResponse = (
  { model, metadata = {}, requester }: AiResponseInit,
  given: { id: string; startedAt: string; traceparent: string | null },
): AiResponseResource => ({
  type: AI_RESPONSE_TYPE,
  id: given.id,
  attributes: {
    state: 'streaming',
    seq: 0,
    text: '',
    delta: null,
    model: model ?? null,
    startedAt: given.startedAt,
    finishedAt: null,
    error: null,
    stopReason: null,
    usage: null,
    metadata,
    traceparent: given.traceparent,
  },
  relationships: {
    requester: { data: requester ? { type: 'user', id: requester.id } : null },
  },
})

/** The attributes of the span at the start of a response. */
function spanAttributes(id: string, provider?: string, model?: string): Record<string, string> {
  const attributes: Record<string, string> = {
    'gen_ai.operation.name': 'chat',
    'dovetail.ai.id': id,
  }
  if (provider) attributes['gen_ai.provider.name'] = provider
  if (model) attributes['gen_ai.request.model'] = model
  return attributes
}

/** How the response ended. A span has numbers and names only, and never the text. */
function setEnd(
  span: Pick<OtelSpan, 'setAttribute'>,
  { state, stopReason, usage }: AiResponseResource['attributes'],
): void {
  span.setAttribute('dovetail.ai.state', state)
  if (stopReason) span.setAttribute('gen_ai.response.finish_reasons', [stopReason])
  if (typeof usage?.inputTokens === 'number')
    span.setAttribute('gen_ai.usage.input_tokens', usage.inputTokens)
  if (typeof usage?.outputTokens === 'number')
    span.setAttribute('gen_ai.usage.output_tokens', usage.outputTokens)
}

/** Gives the result of the work to the response: its text, or only its end. */
async function take(response: AiResponseHandle, result: Awaited<AiWork>): Promise<void> {
  if (!isIterable(result)) return response.finish(result ?? {})
  for await (const text of result) {
    if (response.signal.aborted) break
    response.append(text)
  }
  response.finish()
}

async function work(
  response: AiResponseHandle,
  run: (response: AiResponseHandle) => AiWork,
): Promise<AiResponseResource> {
  try {
    await take(response, await run(response))
  } catch (error) {
    // An abort of the call of the provider, after a cancel, is not an error.
    if (!response.signal.aborted) {
      response.fail(error)
      throw error
    }
  }
  return response.resource
}

/** The answer of a request to stop a response. */
async function answerCancel<U extends User>(
  responses: AiResponses,
  options: AiResponsesOptions<U>,
  { user, fields: { id } }: ActionRequest<U, AiResponseAction>,
): Promise<Response> {
  if (typeof id !== 'string' || !id) return refuse(400)
  const response = await responses.get(id)
  if (!response) return refuse(404)
  const mine = response.relationships.requester.data?.id === user.id
  if (!mine && (await options.canCancel?.(user, response)) !== true) return refuse(403)
  await responses.cancel(id)
  return answer(200, { data: (await responses.get(id)) ?? response })
}

/**
 * Streamed AI responses on a Dovetail server.
 *
 *     const ai = aiResponses(server, { otel, provider: 'anthropic' })
 *     await ai.stream({ rooms: `chat:${chat.id}`, model, requester: user }, async response => {
 *       const stream = client.messages.stream({ model, max_tokens, messages }, { signal: response.signal })
 *       stream.on('text', text => response.append(text))
 *       const message = await stream.finalMessage()
 *       return { stopReason: message.stop_reason ?? undefined }
 *     })
 */
export function aiResponses<U extends User = User>(
  server: AiServer<U>,
  options: AiResponsesOptions<U> = {},
): AiResponses {
  const {
    clock = MODULE_CLOCK,
    throttleMs = 50,
    keepMs = 5 * 60_000,
    maxLength = 1_000_000,
    store = new MemoryAiStore(),
    otel,
    id: makeId = randomId,
  } = options
  const open = new Map<string, AiResponseHandle>()
  const timers = new Set<unknown>()
  let stopped = false

  const stopSnapshot = server.snapshot(async room =>
    (await store.list(room, clock.now())).map(response => ({ data: response })),
  )
  const now = () => new Date(clock.now()).toISOString()
  const report = (error: unknown) => options.onError?.(error)

  function start(init: AiResponseInit = {}): AiResponseHandle {
    const id = init.id ?? makeId()
    const rooms = roomsOf(init.rooms, aiRoom(id))
    const traceparent = traceparentOf(otel, init.traceparent)
    const response = newResponse(init, { id, startedAt: now(), traceparent })
    const a = response.attributes
    const abort = new AbortController()
    /** The text that no message has yet. */
    let waiting = ''
    let sentAt = Number.NEGATIVE_INFINITY
    let timer: unknown

    const save = () => {
      const expiresAt = isAiFinished(a.state) ? clock.now() + keepMs : null
      callStore(() => store.save({ response, rooms, expiresAt }), report)
    }
    /** Sends a message: the whole text, or only the text that waits. */
    const send = (whole: boolean) => {
      if (timer !== undefined) {
        clock.clearTimeout(timer)
        timers.delete(timer)
        timer = undefined
      }
      if (stopped) return
      const delta = waiting
      waiting = ''
      save()
      const sent = structuredClone(response)
      if (!whole) Object.assign(sent.attributes, { text: null, delta })
      publishTo(server, rooms, sent)
    }
    const end = (state: Exclude<AiResponseState, 'streaming'>) => {
      a.state = state
      a.finishedAt = now()
      a.seq++
      open.delete(id)
      send(true)
    }
    /** Another process asked to cancel: this process sees it when it sends a message. */
    const checkCancel = () =>
      callStore(
        () => store.cancelled(id),
        report,
        cancelled => {
          if (cancelled) handle.cancel()
        },
      )
    const flush = () => {
      sentAt = clock.now()
      a.seq++
      send(false)
      checkCancel()
    }

    const handle: AiResponseHandle = {
      id,
      get resource() {
        return response
      },
      signal: abort.signal,
      append(text) {
        if (isAiFinished(a.state) || text === '') return
        const room = maxLength - (a.text ?? '').length
        const taken = text.slice(0, room)
        a.text = (a.text ?? '') + taken
        waiting += taken
        if (taken.length < text.length) {
          a.stopReason = 'max_length'
          abort.abort()
          return end('done')
        }
        const wait = sentAt + throttleMs - clock.now()
        if (wait <= 0) return flush()
        if (timer !== undefined) return
        timer = clock.setTimeout(flush, wait)
        timers.add(timer)
      },
      finish(result = {}) {
        if (isAiFinished(a.state)) return
        a.stopReason = result.stopReason ?? a.stopReason
        if (result.usage)
          a.usage = {
            inputTokens: result.usage.inputTokens ?? null,
            outputTokens: result.usage.outputTokens ?? null,
          }
        end('done')
      },
      fail(error) {
        if (isAiFinished(a.state)) return
        // The message only: a stack can show paths and data of the server.
        a.error = messageOf(error)
        end('failed')
      },
      cancel() {
        if (isAiFinished(a.state)) return
        abort.abort()
        end('cancelled')
      },
    }
    open.set(id, handle)
    save()
    publishTo(server, rooms, response)
    return handle
  }

  async function cancel(id: string): Promise<boolean> {
    const local = open.get(id)
    if (local) {
      local.cancel()
      return true
    }
    const entry = await store.load(id)
    if (!entry || isAiFinished(entry.response.attributes.state)) return false
    await store.cancel(id)
    return true
  }

  const responses: AiResponses = {
    start,
    stream(init, run) {
      if (!otel) return work(start(init), run)
      const id = init.id ?? makeId()
      const span = {
        name: init.model ? `chat ${init.model}` : 'chat',
        attributes: spanAttributes(id, options.provider, init.model),
        traceparent: init.traceparent,
      }
      return inSpan(otel, span, async active => {
        // The trace of the response is this span: `traceparent` comes from the active context.
        const { traceparent: _given, ...rest } = init
        const response = start({ ...rest, id })
        try {
          return await work(response, run)
        } finally {
          setEnd(active, response.resource.attributes)
        }
      })
    },
    cancel,
    async get(id) {
      return open.get(id)?.resource ?? (await store.load(id))?.response
    },

    fetch: actionEndpoint(server, { actions: AI_RESPONSE_ACTIONS, most: MAX_BODY }, request =>
      answerCancel(responses, options, request),
    ),

    stop() {
      stopped = true
      stopSnapshot()
      for (const timer of timers) clock.clearTimeout(timer)
      timers.clear()
    },
  }
  return responses
}
