// Streamed AI responses: a server sends the text of a model to the members of a room, as it
// comes. A response is an `ai-response` resource in the store feed, so it needs no new message
// and works on each transport. The module does not call a model: your code reads the stream of
// your provider, and gives each piece of text to the response.
import { AI_RESPONSE_TYPE, aiRoom, isAiFinished } from '@dovetail-ts/protocol'
import type {
  AiResponseResource,
  AiResponseState,
  AiUsage,
  JsonApiDocument,
  JsonValue,
} from '@dovetail-ts/protocol'
import type { OtelApi } from './jobs'
import type { ServerClock, SnapshotProvider, User } from './server'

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

const REAL_CLOCK: ServerClock = {
  now: () => Date.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: id => clearTimeout(id as ReturnType<typeof setTimeout>),
}
const JSON_API = { 'content-type': 'application/vnd.api+json' }
const MAX_BODY = 4096
const TITLES: Record<number, string> = {
  400: 'Bad request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not found',
  405: 'Method not allowed',
  413: 'Content too large',
}

const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: JSON_API })
const refuse = (status: number) =>
  answer(status, { errors: [{ status: String(status), title: TITLES[status] }] })
const isIterable = (value: unknown): value is AsyncIterable<string> =>
  typeof value === 'object' && value !== null && Symbol.asyncIterator in value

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
  const clock = options.clock ?? REAL_CLOCK
  const throttleMs = options.throttleMs ?? 50
  const keepMs = options.keepMs ?? 5 * 60_000
  const maxLength = options.maxLength ?? 1_000_000
  const store = options.store ?? new MemoryAiStore()
  const { otel } = options
  const makeId = options.id ?? (() => crypto.randomUUID())
  const open = new Map<string, AiResponseHandle>()
  const timers = new Set<unknown>()
  let stopped = false

  const stopSnapshot = server.snapshot(async room =>
    (await store.list(room, clock.now())).map(response => ({ data: response })),
  )
  const now = () => new Date(clock.now()).toISOString()
  const report = (error: unknown) => options.onError?.(error)

  function traceparent(given: string | undefined): string | null {
    if (given !== undefined) return given
    if (!otel) return null
    const carrier: Record<string, string> = {}
    otel.propagation.inject(otel.context.active() as never, carrier)
    return carrier['traceparent'] ?? null
  }

  function start(init: AiResponseInit = {}): AiResponseHandle {
    const id = init.id ?? makeId()
    const rooms = init.rooms === undefined ? [aiRoom(id)] : [init.rooms].flat()
    const response: AiResponseResource = {
      type: AI_RESPONSE_TYPE,
      id,
      attributes: {
        state: 'streaming',
        seq: 0,
        text: '',
        delta: null,
        model: init.model ?? null,
        startedAt: now(),
        finishedAt: null,
        error: null,
        stopReason: null,
        usage: null,
        metadata: init.metadata ?? {},
        traceparent: traceparent(init.traceparent),
      },
      relationships: {
        requester: { data: init.requester ? { type: 'user', id: init.requester.id } : null },
      },
    }
    const a = response.attributes
    const abort = new AbortController()
    /** The text that no message has yet. */
    let waiting = ''
    let sentAt = Number.NEGATIVE_INFINITY
    let timer: unknown

    const save = () => {
      const expiresAt = isAiFinished(a.state) ? clock.now() + keepMs : null
      try {
        const saved = store.save({ response, rooms, expiresAt })
        if (saved instanceof Promise) saved.catch(report)
      } catch (error) {
        report(error)
      }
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
      // A copy for each room, because the feed log of the server keeps the document.
      for (const room of rooms) server.publish(room, { data: structuredClone(sent) })
    }
    const end = (state: Exclude<AiResponseState, 'streaming'>) => {
      a.state = state
      a.finishedAt = now()
      a.seq++
      open.delete(id)
      send(true)
    }
    /** Another process asked to cancel: this process sees it when it sends a message. */
    const checkCancel = () => {
      const stopNow = (cancelled: boolean) => {
        if (!cancelled || isAiFinished(a.state)) return
        abort.abort()
        end('cancelled')
      }
      try {
        const cancelled = store.cancelled(id)
        if (cancelled instanceof Promise) cancelled.then(stopNow).catch(report)
        else stopNow(cancelled)
      } catch (error) {
        report(error)
      }
    }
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
        a.error = error instanceof Error ? error.message : String(error)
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
    for (const room of rooms) server.publish(room, { data: structuredClone(response) })
    return handle
  }

  async function work(
    response: AiResponseHandle,
    run: (response: AiResponseHandle) => AiWork,
  ): Promise<AiResponseResource> {
    try {
      const result = await run(response)
      if (isIterable(result)) {
        for await (const text of result) {
          if (response.signal.aborted) break
          response.append(text)
        }
        response.finish()
      } else response.finish(result ?? {})
    } catch (error) {
      // An abort of the call of the provider, after a cancel, is not an error.
      if (!response.signal.aborted) {
        response.fail(error)
        throw error
      }
    }
    return response.resource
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
      const parent =
        init.traceparent === undefined
          ? otel.context.active()
          : otel.propagation.extract(otel.context.active() as never, {
              traceparent: init.traceparent,
            })
      const attributes: Record<string, string> = {
        'gen_ai.operation.name': 'chat',
        'dovetail.ai.id': id,
      }
      if (options.provider) attributes['gen_ai.provider.name'] = options.provider
      if (init.model) attributes['gen_ai.request.model'] = init.model
      return otel.trace
        .getTracer('@dovetail-ts/server')
        .startActiveSpan(
          init.model ? `chat ${init.model}` : 'chat',
          { attributes },
          parent as never,
          async span => {
            // The trace of the response is this span: `traceparent` comes from the active context.
            const { traceparent: _given, ...rest } = init
            const response = start({ ...rest, id })
            const a = response.resource.attributes
            try {
              return await work(response, run)
            } catch (error) {
              const known = error instanceof Error ? error : new Error(String(error))
              span.recordException(known)
              span.setStatus({ code: otel.SpanStatusCode.ERROR, message: known.message })
              throw error
            } finally {
              // The span has numbers and names only, and never the text of the response.
              span.setAttribute('dovetail.ai.state', a.state)
              if (a.stopReason) span.setAttribute('gen_ai.response.finish_reasons', [a.stopReason])
              if (typeof a.usage?.inputTokens === 'number')
                span.setAttribute('gen_ai.usage.input_tokens', a.usage.inputTokens)
              if (typeof a.usage?.outputTokens === 'number')
                span.setAttribute('gen_ai.usage.output_tokens', a.usage.outputTokens)
              span.end()
            }
          },
        )
    },
    cancel,
    async get(id) {
      return open.get(id)?.resource ?? (await store.load(id))?.response
    },

    async fetch(request) {
      if (request.method !== 'POST') return refuse(405)
      const header = request.headers.get('authorization') ?? ''
      const user = await server.authenticate(
        header.startsWith('Bearer ') ? header.slice(7) : undefined,
      )
      if (!user) return refuse(401)
      const text = await request.text()
      if (text.length > MAX_BODY) return refuse(413)
      let asked: { action?: unknown; id?: unknown }
      try {
        const parsed: unknown = JSON.parse(text)
        if (typeof parsed !== 'object' || parsed === null) return refuse(400)
        asked = parsed
      } catch {
        return refuse(400)
      }
      if (asked.action !== 'cancel' || typeof asked.id !== 'string' || !asked.id) return refuse(400)
      const response = await responses.get(asked.id)
      if (!response) return refuse(404)
      const mine = response.relationships.requester.data?.id === user.id
      if (!mine && (await options.canCancel?.(user, response)) !== true) return refuse(403)
      await cancel(asked.id)
      return answer(200, { data: (await responses.get(asked.id)) ?? response })
    },

    stop() {
      stopped = true
      stopSnapshot()
      for (const timer of timers) clock.clearTimeout(timer)
      timers.clear()
    },
  }
  return responses
}
