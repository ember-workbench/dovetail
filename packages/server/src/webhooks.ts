// Webhook inbox and outbox. The inbox takes the webhooks of other services: it checks the
// signature, takes each webhook only once, and gives it to the handler of the app. The outbox
// sends the webhooks of the app: it signs each request, and tries again after a failure. Each
// delivery is a `webhook-delivery` resource in the store feed, so the members of a room see
// each one live, on each transport.
import {
  WEBHOOK_ACTIONS,
  WEBHOOK_DELIVERY_TYPE,
  WEBHOOK_ROOM,
  isWebhookFinished,
  webhookUrlLabel,
} from '@dovetail-ts/protocol'
import type { JsonApiDocument, JsonValue, WebhookDeliveryResource } from '@dovetail-ts/protocol'
import type { OtelApi, OtelSpan } from './jobs'
import type { ServerClock, SnapshotProvider, User } from './server'
import { signWebhook } from './webhook-signature'
import type { WebhookVerifier } from './webhook-signature'

/** The part of a Dovetail server that the webhooks use. */
export interface WebhookServer<U extends User = User> {
  publish(room: string, document: JsonApiDocument): string
  snapshot(provider: SnapshotProvider<U>): () => void
  authenticate(token: string | undefined): Promise<U | null>
}

/** A delivery in a store: the resource, its rooms, the body, and when the store drops it. */
export interface StoredWebhook {
  delivery: WebhookDeliveryResource
  rooms: readonly string[]
  /** The body of the webhook, as text. Only the server reads it. */
  body: string
  /** Milliseconds since the epoch. Null while the delivery is in work. */
  expiresAt: number | null
}

/**
 * Keeps the deliveries. With more than one process, give each process a store that the
 * processes share. Each method can give a promise.
 */
export interface WebhookStore {
  /**
   * Keeps a new delivery. Gives false, and keeps nothing, when a delivery with the id is there:
   * the inbox uses that to take a webhook only once, so it must be atomic.
   */
  create(entry: StoredWebhook): boolean | Promise<boolean>
  save(entry: StoredWebhook): void | Promise<void>
  load(id: string): StoredWebhook | undefined | Promise<StoredWebhook | undefined>
  /** The newest `limit` deliveries of a room that are not expired at `now`, the oldest first. */
  list(
    room: string,
    now: number,
    limit: number,
  ): readonly WebhookDeliveryResource[] | Promise<readonly WebhookDeliveryResource[]>
  /** The ids of the outbox deliveries that wait for an attempt at `now` or before. */
  due(now: number): readonly string[] | Promise<readonly string[]>
}

/** The deliveries in the memory of one process. For one process, and for tests. */
export class MemoryWebhookStore implements WebhookStore {
  readonly #entries = new Map<string, StoredWebhook>()

  create(entry: StoredWebhook): boolean {
    if (this.#entries.has(entry.delivery.id)) return false
    this.save(entry)
    return true
  }

  save(entry: StoredWebhook): void {
    this.#entries.set(entry.delivery.id, structuredClone(entry))
  }

  load(id: string): StoredWebhook | undefined {
    const entry = this.#entries.get(id)
    return entry && structuredClone(entry)
  }

  list(room: string, now: number, limit: number): WebhookDeliveryResource[] {
    const found: WebhookDeliveryResource[] = []
    for (const [id, entry] of this.#entries) {
      if (entry.expiresAt !== null && entry.expiresAt <= now) this.#entries.delete(id)
      else if (entry.rooms.includes(room)) found.push(structuredClone(entry.delivery))
    }
    return found.slice(-limit)
  }

  due(now: number): string[] {
    const ids: string[] = []
    for (const [id, { delivery }] of this.#entries) {
      const { direction, state, nextAttemptAt } = delivery.attributes
      if (direction !== 'out' || isWebhookFinished(state)) continue
      if (nextAttemptAt === null || Date.parse(nextAttemptAt) <= now) ids.push(id)
    }
    return ids
  }
}

/** A webhook of the inbox, for the handler of the app. The signature is checked. */
export interface InboundWebhook {
  /** The id that the sender gave. */
  id: string
  event: string | null
  /** The body as it came. */
  body: string
  /** The body as JSON. Null when it is not JSON. */
  payload: JsonValue | null
  delivery: WebhookDeliveryResource
}

/** A service that sends webhooks to the app. */
export interface WebhookSource {
  /** Checks the signature: `standardWebhook(secret)`, `githubWebhook(secret)`, `stripeWebhook(secret)` or your function. */
  verify: WebhookVerifier
  /** The work of the app for one webhook. The delivery fails when it throws. */
  handle(webhook: InboundWebhook): unknown
}

/** Where the outbox sends: the URL, and the secret that signs each request. */
export interface WebhookEndpoint {
  url: string
  /** `whsec_<Base64>`, or text. The receiver has the same secret. */
  secret: string
}

export interface WebhooksOptions<U extends User = User> {
  store?: WebhookStore
  /** The rooms that get each delivery. Default `webhooks`. */
  rooms?: string | readonly string[]
  clock?: ServerClock
  /** Makes the id of an outbox delivery that has none. Default `crypto.randomUUID()`. */
  id?: () => string
  /** Sends the requests of the outbox. Default: the global `fetch`. */
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  /**
   * The wait before each new attempt, in milliseconds. A delivery has one more attempt than
   * this list has waits. Default: 5 seconds, 30 seconds, 5 minutes, 30 minutes, 2 hours.
   */
  backoffMs?: readonly number[]
  /** The most time of one attempt, in milliseconds. Default 10000. */
  timeoutMs?: number
  /** The time that a finished delivery stays for a member that joins later. Default 7 days. */
  keepMs?: number
  /** The most deliveries that a member that joins a room gets. Default 100. */
  limit?: number
  /** The most bytes of the body of an inbox webhook. Default 1048576. */
  maxBody?: number
  /** True when `user` can ask for one more attempt of a delivery. Default: no user can. */
  canManage?(user: U, delivery: WebhookDeliveryResource): boolean | Promise<boolean>
  /**
   * True when the outbox can send to the URL. Default: only `https`, and no host that is an IP
   * address, `localhost` or a local name, so a URL of a customer cannot reach your network.
   */
  allowUrl?(url: URL): boolean | Promise<boolean>
  /** Gives an endpoint that `endpoint()` did not add, as one of a customer in your database. */
  endpoints?(
    name: string,
  ): WebhookEndpoint | undefined | null | Promise<WebhookEndpoint | undefined | null>
  /** `import * as otel from '@opentelemetry/api'`: a span for each attempt and each handler. */
  otel?: OtelApi
  /** Gets an error of the store or of a timer. */
  onError?: (error: unknown) => void
}

export interface OutboundWebhook {
  /** The kind of event, as `invoice.paid`. */
  event: string
  /** The data of the event. The receiver gets `{ "type", "timestamp", "data" }`. */
  payload: JsonValue
  /** The id of the delivery, and the `webhook-id` of each attempt. Default: a new id. */
  id?: string
  /** The rooms that get this delivery. Default: the rooms of the options. */
  rooms?: string | readonly string[]
  /** The W3C trace context of the code that sends. Default: the active context. */
  traceparent?: string
}

export interface Webhooks {
  /** Adds a service that sends webhooks to the app. Mount `receive` for it. */
  source(name: string, source: WebhookSource): void
  /** Adds a place where the outbox sends. */
  endpoint(name: string, endpoint: WebhookEndpoint): void
  /**
   * The inbox: one request of a source. Mount it at `POST <path>/webhooks/<name>`. It answers
   * 200 when the webhook is kept, also when the handler fails, so the sender does not send it
   * again. It answers 401 for a bad signature.
   */
  receive(name: string, request: Request): Promise<Response>
  /**
   * The outbox: keeps a delivery, publishes it, and starts the first attempt. It does not wait
   * for the attempt.
   */
  send(endpoint: string, webhook: OutboundWebhook): Promise<WebhookDeliveryResource>
  /**
   * One more attempt of a delivery now: the outbox sends it again, and the inbox runs the
   * handler again when it failed. Undefined when there is no such delivery.
   */
  retry(id: string): Promise<WebhookDeliveryResource | undefined>
  get(id: string): Promise<WebhookDeliveryResource | undefined>
  /**
   * Starts the attempts that are due in the store. Call it when the process starts, and from a
   * schedule when the process can stop between two attempts. Gives the number of deliveries.
   */
  resume(): Promise<number>
  /** Resolves when no attempt and no handler is in work. For tests. */
  idle(): Promise<void>
  /**
   * The HTTP endpoint for the app: `POST` with `{ "action": "retry", "id" }` and
   * `Authorization: Bearer <token>`. Mount it at `<path>/webhooks`.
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
const MAX_REQUEST = 4096
const TITLES: Record<number, string> = {
  400: 'Bad request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not found',
  405: 'Method not allowed',
  413: 'Content too large',
}
const TRACEPARENT = /^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/

const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: JSON_API })
const refuse = (status: number) =>
  answer(status, { errors: [{ status: String(status), title: TITLES[status] }] })
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** The default rule of the outbox: a public `https` URL with a host name. */
export function isPublicHttpsUrl(url: URL): boolean {
  if (url.protocol !== 'https:') return false
  const host = url.hostname.toLowerCase()
  // An IP address, in each form that a URL can have: IPv6 in brackets, or only digits and dots.
  if (host.startsWith('[') || /^[\d.]+$/.test(host) || !host.includes('.')) return false
  return !/(^|\.)(localhost|local|internal|lan|home|intranet)$/.test(host)
}

async function readBody(request: Request, most: number): Promise<string | null> {
  const bytes = new Uint8Array(await request.arrayBuffer())
  if (bytes.length > most) return null
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

/**
 * The webhook inbox and outbox of a Dovetail server.
 *
 *     const hooks = webhooks(server, { canManage: user => user.admin })
 *     hooks.source('stripe', { verify: stripeWebhook(secret), handle: event => bill(event) })
 *     hooks.endpoint('crm', { url: 'https://crm.example.com/hooks', secret })
 *     await hooks.send('crm', { event: 'invoice.paid', payload: { id: invoice.id } })
 */
export function webhooks<U extends User = User>(
  server: WebhookServer<U>,
  options: WebhooksOptions<U> = {},
): Webhooks {
  const clock = options.clock ?? REAL_CLOCK
  const store = options.store ?? new MemoryWebhookStore()
  const defaultRooms = [options.rooms ?? WEBHOOK_ROOM].flat()
  const backoffMs = options.backoffMs ?? [5_000, 30_000, 300_000, 1_800_000, 7_200_000]
  const timeoutMs = options.timeoutMs ?? 10_000
  const keepMs = options.keepMs ?? 7 * 24 * 3_600_000
  const limit = options.limit ?? 100
  const maxBody = options.maxBody ?? 1_048_576
  const send = options.fetch ?? ((url, init) => globalThis.fetch(url, init))
  const allowUrl = options.allowUrl ?? isPublicHttpsUrl
  const makeId = options.id ?? (() => crypto.randomUUID())
  const { otel } = options
  const sources = new Map<string, WebhookSource>()
  const endpoints = new Map<string, WebhookEndpoint>()
  /** The timer of the next attempt of each delivery of this process. */
  const timers = new Map<string, unknown>()
  /** The deliveries with an attempt or a handler in work in this process. */
  const busy = new Map<string, Promise<unknown>>()
  let stopped = false

  const stopSnapshot = server.snapshot(async room =>
    (await store.list(room, clock.now(), limit)).map(delivery => ({ data: delivery })),
  )
  const iso = (at: number) => new Date(at).toISOString()
  const report = (error: unknown) => options.onError?.(error)

  function activeTrace(): string | null {
    if (!otel) return null
    const carrier: Record<string, string> = {}
    otel.propagation.inject(otel.context.active() as never, carrier)
    return carrier['traceparent'] ?? null
  }

  /** Runs `run` in a span that continues the trace of the delivery. With no API, it only runs. */
  function span<T>(
    name: string,
    delivery: WebhookDeliveryResource,
    run: (span: OtelSpan | undefined) => Promise<T>,
  ): Promise<T> {
    if (!otel) return run(undefined)
    const a = delivery.attributes
    const parent = a.traceparent
      ? otel.propagation.extract(otel.context.active() as never, { traceparent: a.traceparent })
      : otel.context.active()
    // The span has ids and names only, and never the body of a webhook.
    const attributes: Record<string, string | number> = {
      'dovetail.webhook.id': delivery.id,
      'dovetail.webhook.direction': a.direction,
      'dovetail.webhook.peer': a.peer,
      'dovetail.webhook.attempt': a.attempts,
    }
    if (a.event) attributes['dovetail.webhook.event'] = a.event
    return otel.trace
      .getTracer('@dovetail-ts/server')
      .startActiveSpan(name, { attributes }, parent as never, async active => {
        try {
          return await run(active)
        } finally {
          active.setAttribute('dovetail.webhook.state', a.state)
          if (a.status !== null) active.setAttribute('http.response.status_code', a.status)
          if (a.error !== null)
            active.setStatus({ code: otel.SpanStatusCode.ERROR, message: a.error })
          active.end()
        }
      })
  }

  async function publish(entry: StoredWebhook): Promise<void> {
    const finished = isWebhookFinished(entry.delivery.attributes.state)
    entry.expiresAt = finished ? clock.now() + keepMs : null
    await store.save(entry)
    if (stopped) return
    // A copy for each room, because the feed log of the server keeps the document.
    for (const room of entry.rooms) server.publish(room, { data: structuredClone(entry.delivery) })
  }

  /** Runs the work of a delivery, one at a time for each delivery in this process. */
  function work(id: string, run: () => Promise<void>): Promise<void> {
    const before = busy.get(id) ?? Promise.resolve()
    const next = before
      .then(run)
      .catch(report)
      .finally(() => {
        if (busy.get(id) === next) busy.delete(id)
      })
    busy.set(id, next)
    return next
  }

  function schedule(id: string, at: number): void {
    const old = timers.get(id)
    if (old !== undefined) clock.clearTimeout(old)
    if (stopped) return
    const timer = clock.setTimeout(
      () => {
        timers.delete(id)
        void work(id, () => attempt(id, false))
      },
      Math.max(at - clock.now(), 0),
    )
    timers.set(id, timer)
  }

  /** One request of the outbox. Gives the HTTP status, or the message of the error. */
  async function post(
    entry: StoredWebhook,
    active: OtelSpan | undefined,
  ): Promise<{ status: number | null; error: string | null }> {
    const { delivery, body } = entry
    const endpoint =
      endpoints.get(delivery.attributes.peer) ??
      (await options.endpoints?.(delivery.attributes.peer))
    if (!endpoint) return { status: null, error: 'There is no endpoint with this name' }
    let url: URL
    try {
      url = new URL(endpoint.url)
    } catch {
      return { status: null, error: 'The URL of the endpoint is not valid' }
    }
    if (!(await allowUrl(url))) return { status: null, error: 'The URL is not allowed' }
    const timestamp = Math.floor(clock.now() / 1000)
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'webhook-id': delivery.id,
      'webhook-timestamp': String(timestamp),
      'webhook-signature': await signWebhook({
        secret: endpoint.secret,
        id: delivery.id,
        timestamp,
        body,
      }),
    }
    // In a span, the receiver continues the trace of this attempt.
    const trace = active ? activeTrace() : delivery.attributes.traceparent
    if (trace) headers['traceparent'] = trace
    const abort = new AbortController()
    let timedOut = false
    const timer = clock.setTimeout(() => {
      timedOut = true
      abort.abort()
    }, timeoutMs)
    try {
      // A redirect is a failure: the signature is for this URL, and the new one is not checked.
      const response = await send(url.href, {
        method: 'POST',
        headers,
        body,
        redirect: 'manual',
        signal: abort.signal,
      })
      await response.body?.cancel().catch(() => undefined)
      const ok = response.status >= 200 && response.status < 300
      return { status: response.status, error: ok ? null : `HTTP ${response.status}` }
    } catch (error) {
      const seconds = Math.round(timeoutMs / 100) / 10
      return {
        status: null,
        error: timedOut ? `No answer in ${seconds} seconds` : messageOf(error),
      }
    } finally {
      clock.clearTimeout(timer)
    }
  }

  /** One attempt of an outbox delivery. `manual`: a person asked, so a finished one goes again. */
  async function attempt(id: string, manual: boolean): Promise<void> {
    const entry = await store.load(id)
    if (!entry || entry.delivery.attributes.direction !== 'out') return
    const a = entry.delivery.attributes
    if (isWebhookFinished(a.state) && !manual) return
    const old = timers.get(id)
    if (old !== undefined) {
      clock.clearTimeout(old)
      timers.delete(id)
    }
    a.attempts++
    const started = clock.now()
    await span(`webhook send ${a.peer}`, entry.delivery, async active => {
      const result = await post(entry, active)
      const now = clock.now()
      a.status = result.status
      a.error = result.error
      a.durationMs = now - started
      const wait = backoffMs[a.attempts - 1]
      if (result.error === null) Object.assign(a, { state: 'delivered', nextAttemptAt: null })
      else if (wait === undefined) Object.assign(a, { state: 'failed', nextAttemptAt: null })
      else Object.assign(a, { state: 'retrying', nextAttemptAt: iso(now + wait) })
      a.finishedAt = isWebhookFinished(a.state) ? iso(now) : null
      await publish(entry)
      if (a.state === 'retrying' && wait !== undefined) schedule(id, now + wait)
    })
  }

  /** Runs the handler of the app for an inbox delivery. */
  async function handle(id: string, externalId: string): Promise<void> {
    const entry = await store.load(id)
    if (!entry || entry.delivery.attributes.direction !== 'in') return
    const a = entry.delivery.attributes
    if (a.state === 'delivered') return
    const source = sources.get(a.peer)
    a.attempts++
    const started = clock.now()
    await span(`webhook receive ${a.peer}`, entry.delivery, async () => {
      try {
        if (!source) throw new Error('There is no source with this name')
        let payload: JsonValue | null = null
        try {
          payload = JSON.parse(entry.body) as JsonValue
        } catch {
          payload = null
        }
        await source.handle({
          id: externalId,
          event: a.event,
          body: entry.body,
          payload,
          delivery: structuredClone(entry.delivery),
        })
        Object.assign(a, { state: 'delivered', error: null })
      } catch (error) {
        // The message only: a stack can show paths and data of the server.
        Object.assign(a, { state: 'failed', error: messageOf(error) })
      }
      const now = clock.now()
      a.durationMs = now - started
      a.finishedAt = iso(now)
      await publish(entry)
    })
  }

  const prefixOf = (name: string) => `${name}:`

  const hooks: Webhooks = {
    source(name, source) {
      if (!name || name.includes(':')) throw new Error('dovetail: a source name has no colon')
      sources.set(name, source)
    },
    endpoint(name, endpoint) {
      endpoints.set(name, endpoint)
    },

    async receive(name, request) {
      const source = sources.get(name)
      if (!source) return refuse(404)
      if (request.method !== 'POST') return refuse(405)
      const body = await readBody(request, maxBody)
      if (body === null) return refuse(413)
      const verified = await source.verify({ headers: request.headers, body }, clock.now())
      if (!verified) return refuse(401)
      const id = `${prefixOf(name)}${verified.id}`
      const given = request.headers.get('traceparent')
      const delivery: WebhookDeliveryResource = {
        type: WEBHOOK_DELIVERY_TYPE,
        id,
        attributes: {
          direction: 'in',
          state: 'pending',
          event: verified.event,
          peer: name,
          url: null,
          attempts: 0,
          maxAttempts: 1,
          status: null,
          error: null,
          createdAt: iso(clock.now()),
          nextAttemptAt: null,
          finishedAt: null,
          durationMs: null,
          traceparent: given && TRACEPARENT.test(given) ? given : activeTrace(),
        },
      }
      const entry: StoredWebhook = { delivery, rooms: defaultRooms, body, expiresAt: null }
      // A sender sends a webhook again when it gets no answer in time. The second one does no work.
      if (!(await store.create(entry))) return answer(200, { meta: { duplicate: true } })
      for (const room of entry.rooms) server.publish(room, { data: structuredClone(delivery) })
      await work(id, () => handle(id, verified.id))
      return answer(200, { meta: { duplicate: false } })
    },

    async send(endpoint, webhook) {
      const id = webhook.id ?? makeId()
      const now = clock.now()
      const known = endpoints.get(endpoint) ?? (await options.endpoints?.(endpoint))
      const delivery: WebhookDeliveryResource = {
        type: WEBHOOK_DELIVERY_TYPE,
        id,
        attributes: {
          direction: 'out',
          state: 'pending',
          event: webhook.event,
          peer: endpoint,
          url: known ? webhookUrlLabel(known.url) : null,
          attempts: 0,
          maxAttempts: backoffMs.length + 1,
          status: null,
          error: null,
          createdAt: iso(now),
          nextAttemptAt: null,
          finishedAt: null,
          durationMs: null,
          traceparent: webhook.traceparent ?? activeTrace(),
        },
      }
      const body = JSON.stringify({
        type: webhook.event,
        timestamp: iso(now),
        data: webhook.payload,
      })
      const rooms = webhook.rooms === undefined ? defaultRooms : [webhook.rooms].flat()
      const entry: StoredWebhook = { delivery, rooms, body, expiresAt: null }
      if (!(await store.create(entry)))
        throw new Error(`dovetail: there is a webhook delivery with the id ${id}`)
      for (const room of rooms) server.publish(room, { data: structuredClone(delivery) })
      void work(id, () => attempt(id, false))
      return structuredClone(delivery)
    },

    async retry(id) {
      const entry = await store.load(id)
      if (!entry) return undefined
      if (entry.delivery.attributes.direction === 'out') await work(id, () => attempt(id, true))
      else {
        const source = prefixOf(entry.delivery.attributes.peer)
        await work(id, () => handle(id, id.slice(source.length)))
      }
      return (await store.load(id))?.delivery
    },

    async get(id) {
      return (await store.load(id))?.delivery
    },

    async resume() {
      const ids = await store.due(clock.now())
      for (const id of ids) if (!busy.has(id)) void work(id, () => attempt(id, false))
      return ids.length
    },

    async idle() {
      while (busy.size > 0) await Promise.all([...busy.values()])
    },

    async fetch(request) {
      if (request.method !== 'POST') return refuse(405)
      const header = request.headers.get('authorization') ?? ''
      const user = await server.authenticate(
        header.startsWith('Bearer ') ? header.slice(7) : undefined,
      )
      if (user === null) return refuse(401)
      const text = await readBody(request, MAX_REQUEST)
      if (text === null) return refuse(413)
      let asked: unknown
      try {
        asked = JSON.parse(text)
      } catch {
        return refuse(400)
      }
      if (typeof asked !== 'object' || asked === null) return refuse(400)
      const { action, id } = asked as { action?: unknown; id?: unknown }
      if (!WEBHOOK_ACTIONS.some(known => known === action)) return refuse(400)
      if (typeof id !== 'string' || id === '') return refuse(400)
      const delivery = await hooks.get(id)
      if (!delivery) return refuse(404)
      if ((await options.canManage?.(user, delivery)) !== true) return refuse(403)
      return answer(200, { data: (await hooks.retry(id)) ?? delivery })
    },

    stop() {
      stopped = true
      stopSnapshot()
      for (const timer of timers.values()) clock.clearTimeout(timer)
      timers.clear()
    },
  }
  return hooks
}
