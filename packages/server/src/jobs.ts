// Live job status: a server tells the members of a room how far a long piece of work is. A job
// is a `job` resource in the store feed, so it needs no new message and works on each transport.
import { JOB_TYPE, isFinished, jobRoom } from '@dovetail-ts/protocol'
import type {
  JobResource,
  JsonApiDocument,
  JsonValue,
  ResourceIdentifier,
} from '@dovetail-ts/protocol'
import type { ServerClock, SnapshotProvider, User } from './server'

/** The part of a Dovetail server that the tracker uses. */
export interface JobServer<U extends User = User> {
  publish(room: string, document: JsonApiDocument): string
  remove(room: string, ref: ResourceIdentifier): string
  snapshot(provider: SnapshotProvider<U>): () => void
}

/** A span of OpenTelemetry, as far as the tracker uses it. */
export interface OtelSpan {
  setAttribute(key: string, value: string | number | boolean | string[]): unknown
  recordException(error: Error): unknown
  setStatus(status: { code: number; message?: string }): unknown
  end(): void
}

/**
 * The OpenTelemetry API, as far as the tracker uses it. Give the module itself:
 * `import * as otel from '@opentelemetry/api'`. With no SDK, each call does nothing.
 */
export interface OtelApi {
  trace: {
    getTracer(
      name: string,
      version?: string,
    ): {
      startActiveSpan<T>(
        name: string,
        options: { attributes?: Record<string, string | number | boolean | string[]> },
        context: never,
        run: (span: OtelSpan) => T,
      ): T
    }
  }
  context: { active(): unknown }
  propagation: {
    inject(context: never, carrier: Record<string, string>): void
    extract(context: never, carrier: Record<string, string>): unknown
  }
  SpanStatusCode: { ERROR: number }
}

/** A job in a store: the resource, its rooms, and the time after which the store drops it. */
export interface StoredJob {
  job: JobResource
  rooms: readonly string[]
  /** Milliseconds since the epoch. Null while the job is not finished. */
  expiresAt: number | null
}

/**
 * Keeps the jobs for the members that join later. With more than one process, give each tracker
 * a store that the processes share. Each method can give a promise.
 */
export interface JobStore {
  save(entry: StoredJob): void | Promise<void>
  load(id: string): StoredJob | undefined | Promise<StoredJob | undefined>
  /** The jobs of a room that are not expired at `now`, the oldest first. */
  list(room: string, now: number): readonly JobResource[] | Promise<readonly JobResource[]>
}

/** The jobs in the memory of one process. For one process, and for tests. */
export class MemoryJobStore implements JobStore {
  readonly #jobs = new Map<string, StoredJob>()

  save(entry: StoredJob): void | Promise<void> {
    this.#jobs.set(entry.job.id, structuredClone(entry))
  }

  load(id: string): StoredJob | undefined {
    const entry = this.#jobs.get(id)
    return entry && structuredClone(entry)
  }

  list(room: string, now: number): JobResource[] {
    const found: JobResource[] = []
    for (const [id, entry] of this.#jobs) {
      if (entry.expiresAt !== null && entry.expiresAt <= now) this.#jobs.delete(id)
      else if (entry.rooms.includes(room)) found.push(structuredClone(entry.job))
    }
    return found
  }
}

export interface JobTrackerOptions {
  /** The log lines that a job keeps. Default 50. */
  logLines?: number
  /**
   * The shortest time between two publishes of progress or log lines of one job, in
   * milliseconds. A change of state goes out at once. Default 100.
   */
  throttleMs?: number
  /** The time that a finished job stays for a member that joins later. Default 5 minutes. */
  keepMs?: number
  store?: JobStore
  clock?: ServerClock
  /** Makes the id of a job that has none. Default `crypto.randomUUID()`. */
  id?: () => string
  /** `import * as otel from '@opentelemetry/api'`: the tracker keeps and continues the trace. */
  otel?: OtelApi
  /** Gets an error of the store. */
  onError?: (error: unknown) => void
}

export interface JobInit {
  id?: string
  /** The kind of work, as `export`. Each member of the room reads it. */
  name: string
  /** The rooms that get the job. Default: the room of the job, `job:<id>`. */
  rooms?: string | readonly string[]
  /** The units in all, as rows. */
  total?: number
  message?: string
  /** The W3C trace context of the code that asked for the job. Default: the active context. */
  traceparent?: string
  /** More attributes of the resource. Each member of the room reads them. */
  attributes?: Record<string, JsonValue>
}

export interface JobHandle {
  readonly id: string
  /** The job as it is now. */
  readonly resource: JobResource
  /** The job starts. */
  running(message?: string): void
  /** `progress(0.5)`: the part that is done. `progress(5, 20)`: the units that are done. */
  progress(done: number, total?: number, message?: string): void
  /** Adds a line to the log. */
  log(line: string): void
  succeed(result?: unknown): void
  fail(error: unknown): void
  cancel(): void
}

export interface JobTracker {
  /** Makes a queued job and publishes it. */
  start(init: JobInit): JobHandle
  /** Runs a function as a job: running, then succeeded with its result, or failed. */
  run<T>(init: JobInit, work: (job: JobHandle) => T | Promise<T>): Promise<T>
  /** The handle of a job in the store, as one that another process made. */
  attach(id: string): Promise<JobHandle | undefined>
  /** A job that this tracker made or attached. */
  get(id: string): JobResource | undefined
  /** Removes the snapshot provider and stops the timers. */
  stop(): void
}

const REAL_CLOCK: ServerClock = {
  now: () => Date.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: id => clearTimeout(id as ReturnType<typeof setTimeout>),
}

function isJson(value: unknown, depth = 0): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value !== 'object' || depth > 32) return false
  if (Array.isArray(value)) return value.every(item => isJson(item, depth + 1))
  if (Object.getPrototypeOf(value) !== Object.prototype) return false
  return Object.values(value).every(item => isJson(item, depth + 1))
}

function clamp(part: number): number {
  return Number.isFinite(part) ? Math.min(1, Math.max(0, part)) : 0
}

/**
 * Tracks jobs on a Dovetail server.
 *
 *     const jobs = trackJobs(server)
 *     await jobs.run({ name: 'export', rooms: userRoom(user.id) }, async job => {
 *       for (const [index, row] of rows.entries()) {
 *         await write(row)
 *         job.progress(index + 1, rows.length)
 *       }
 *       return { url }
 *     })
 */
export function trackJobs<U extends User = User>(
  server: JobServer<U>,
  options: JobTrackerOptions = {},
): JobTracker {
  const clock = options.clock ?? REAL_CLOCK
  const logLines = options.logLines ?? 50
  const throttleMs = options.throttleMs ?? 100
  const keepMs = options.keepMs ?? 5 * 60_000
  const store = options.store ?? new MemoryJobStore()
  const otel = options.otel
  const makeId = options.id ?? (() => crypto.randomUUID())
  const known = new Map<string, JobResource>()
  const timers = new Set<unknown>()
  let stopped = false

  const stopSnapshot = server.snapshot(async room =>
    (await store.list(room, clock.now())).map(job => ({ data: job })),
  )
  const now = () => new Date(clock.now()).toISOString()

  function handle(job: JobResource, rooms: readonly string[]): JobHandle {
    const a = job.attributes
    let sentAt = Number.NEGATIVE_INFINITY
    let timer: unknown

    const send = () => {
      if (timer !== undefined) {
        clock.clearTimeout(timer)
        timers.delete(timer)
        timer = undefined
      }
      if (stopped) return
      sentAt = clock.now()
      const expiresAt = isFinished(a.state) ? clock.now() + keepMs : null
      try {
        const saved = store.save({ job, rooms, expiresAt })
        if (saved instanceof Promise) saved.catch(error => options.onError?.(error))
      } catch (error) {
        options.onError?.(error)
      }
      // A copy, because the feed log of the server keeps the document.
      for (const room of rooms) server.publish(room, { data: structuredClone(job) })
    }
    /** Progress and log lines: at most one publish in each interval, and the last one at its end. */
    const sendLater = () => {
      const wait = sentAt + throttleMs - clock.now()
      if (wait <= 0) return send()
      if (timer !== undefined) return
      timer = clock.setTimeout(send, wait)
      timers.add(timer)
    }
    const start = () => {
      a.state = 'running'
      a.startedAt ??= now()
    }
    const end = (state: 'succeeded' | 'failed' | 'cancelled') => {
      a.state = state
      a.finishedAt = now()
      send()
    }
    const open = () => !isFinished(a.state)

    return {
      id: job.id,
      get resource() {
        return job
      },
      running(message) {
        if (!open()) return
        start()
        if (message !== undefined) a.message = message
        send()
      },
      progress(done, total, message) {
        if (!open()) return
        const queued = a.state === 'queued'
        if (queued) start()
        if (total === undefined) a.progress = clamp(done)
        else {
          a.done = done
          a.total = total
          a.progress = clamp(total > 0 ? done / total : 0)
        }
        if (message !== undefined) a.message = message
        if (queued) send()
        else sendLater()
      },
      log(line) {
        if (!open()) return
        a.log = [...a.log, line].slice(-logLines)
        sendLater()
      },
      succeed(result) {
        if (!open()) return
        a.progress = 1
        if (a.total !== null) a.done = a.total
        a.result = isJson(result) ? result : null
        end('succeeded')
      },
      fail(error) {
        if (!open()) return
        // The message only: a stack can show paths and data of the server.
        a.error = error instanceof Error ? error.message : String(error)
        end('failed')
      },
      cancel() {
        if (open()) end('cancelled')
      },
    }
  }

  function traceparent(given: string | undefined): string | null {
    if (given !== undefined) return given
    if (!otel) return null
    const carrier: Record<string, string> = {}
    otel.propagation.inject(otel.context.active() as never, carrier)
    return carrier['traceparent'] ?? null
  }

  function start(init: JobInit): JobHandle {
    const id = init.id ?? makeId()
    const rooms = init.rooms === undefined ? [jobRoom(id)] : [init.rooms].flat()
    const counted = init.total !== undefined
    const job: JobResource = {
      type: JOB_TYPE,
      id,
      attributes: {
        ...init.attributes,
        name: init.name,
        state: 'queued',
        progress: counted ? 0 : null,
        done: counted ? 0 : null,
        total: init.total ?? null,
        message: init.message ?? null,
        log: [],
        queuedAt: now(),
        startedAt: null,
        finishedAt: null,
        error: null,
        result: null,
        traceparent: traceparent(init.traceparent),
      },
    }
    known.set(id, job)
    publishNew(job, rooms)
    return handle(job, rooms)
  }

  /** The first publish of a job. It does not start the interval of the progress. */
  function publishNew(job: JobResource, rooms: readonly string[]): void {
    try {
      const saved = store.save({ job, rooms, expiresAt: null })
      if (saved instanceof Promise) saved.catch(error => options.onError?.(error))
    } catch (error) {
      options.onError?.(error)
    }
    for (const room of rooms) server.publish(room, { data: structuredClone(job) })
  }

  async function work<T>(job: JobHandle, run: (job: JobHandle) => T | Promise<T>): Promise<T> {
    job.running()
    try {
      const result = await run(job)
      job.succeed(result)
      return result
    } catch (error) {
      job.fail(error)
      throw error
    }
  }

  return {
    start,
    async run(init, run) {
      const job = start(init)
      if (!otel) return work(job, run)
      const a = job.resource.attributes
      const parent = a.traceparent
        ? otel.propagation.extract(otel.context.active() as never, { traceparent: a.traceparent })
        : otel.context.active()
      const attributes = { 'dovetail.job.id': job.id, 'dovetail.job.name': a.name }
      const tracer = otel.trace.getTracer('@dovetail-ts/server')
      return tracer.startActiveSpan(
        `job ${a.name}`,
        { attributes },
        parent as never,
        async span => {
          try {
            return await work(job, run)
          } catch (error) {
            const known = error instanceof Error ? error : new Error(String(error))
            span.recordException(known)
            span.setStatus({ code: otel.SpanStatusCode.ERROR, message: known.message })
            throw error
          } finally {
            span.setAttribute('dovetail.job.state', a.state)
            span.end()
          }
        },
      )
    },
    async attach(id) {
      const entry = await store.load(id)
      if (!entry) return undefined
      known.set(id, entry.job)
      return handle(entry.job, entry.rooms)
    },
    get: id => known.get(id),
    stop() {
      stopped = true
      stopSnapshot()
      for (const timer of timers) clock.clearTimeout(timer)
      timers.clear()
    },
  }
}
