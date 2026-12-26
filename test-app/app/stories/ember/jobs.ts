// The data of the job stories and render tests: plain `job` resources, and a live in-page
// server with a job tracker.
import { Connection } from '@dovetail-ts/core'
import { LiveJobs } from '@dovetail-ts/ember'
import type { JobAttributes, JobResource } from '@dovetail-ts/protocol'
import { inPageServer, trackJobs } from '@dovetail-ts/server/browser'
import type { JobHandle } from '@dovetail-ts/server/browser'

const minute = (m: number) => new Date(Date.UTC(2026, 11, 11, 9, m)).toISOString()

/** A `job` resource. The default is a queued export. */
export function job(id: string, attributes: Partial<JobAttributes> = {}): JobResource {
  return {
    type: 'job',
    id,
    attributes: {
      name: 'export',
      state: 'queued',
      progress: null,
      done: null,
      total: null,
      message: null,
      log: [],
      queuedAt: minute(0),
      startedAt: null,
      finishedAt: null,
      error: null,
      result: null,
      traceparent: null,
      ...attributes,
    },
  }
}

export const queued = job('j1', { message: 'Waits for a worker' })
export const running = job('j2', {
  state: 'running',
  progress: 0.25,
  done: 5,
  total: 20,
  message: 'Row 5',
  startedAt: minute(1),
  log: ['Opened orders.csv', 'Read the header', 'Row 5: the date has no year'],
})
export const unknownLength = job('j3', {
  name: 'virus_scan',
  state: 'running',
  message: 'Scans the upload',
  startedAt: minute(1),
})
export const succeeded = job('j4', {
  state: 'succeeded',
  progress: 1,
  done: 20,
  total: 20,
  startedAt: minute(1),
  finishedAt: minute(2),
  result: { url: '/exports/orders.csv' },
})
export const failed = job('j5', {
  name: 'import',
  state: 'failed',
  progress: 0.6,
  done: 12,
  total: 20,
  startedAt: minute(1),
  finishedAt: minute(2),
  error: 'Row 13 has no email address',
})
export const cancelled = job('j6', {
  name: 'nightly_report',
  state: 'cancelled',
  startedAt: minute(1),
  finishedAt: minute(2),
})

/** The room of the live demo. */
export const ROOM = 'exports'

/**
 * An in-page server with a job tracker, and the live jobs of one room on a client connection.
 * `step` moves each job in work one step, so a story needs no timer.
 */
export class JobsDemo {
  readonly page = inPageServer()
  readonly tracker = trackJobs(this.page.server, { throttleMs: 0 })
  readonly connection = new Connection({ transport: () => this.page.connect() })
  readonly live = new LiveJobs(this.connection, ROOM)
  #inWork: { handle: JobHandle; done: number; total: number }[] = []
  #count = 0

  constructor() {
    // The state of a connection is tracked, so it connects after the render that made it.
    void Promise.resolve().then(() => this.connection.connect())
  }

  /** Puts a new export of `total` rows in the queue. */
  start = (total = 4): JobHandle => {
    const handle = this.tracker.start({
      name: 'export',
      rooms: ROOM,
      total,
      id: `demo-${++this.#count}`,
    })
    this.#inWork.push({ handle, done: 0, total })
    return handle
  }

  /** Moves each job in work one row. A job with each row done succeeds. */
  step = (): void => {
    for (const work of [...this.#inWork]) {
      work.done++
      work.handle.progress(work.done, work.total, `Row ${work.done}`)
      work.handle.log(`Wrote row ${work.done}`)
      if (work.done < work.total) continue
      work.handle.succeed({ url: `/exports/${work.handle.id}.csv` })
      this.#inWork = this.#inWork.filter(other => other !== work)
    }
  }

  /** Fails the oldest job in work. */
  fail = (): void => {
    this.#inWork.shift()?.handle.fail(new Error('The disk is full'))
  }

  /** Cancels a job, as the server of an app does after a request of the user. */
  cancel = (id: string): void => {
    const work = this.#inWork.find(other => other.handle.id === id)
    work?.handle.cancel()
    this.#inWork = this.#inWork.filter(other => other !== work)
  }

  stop(): void {
    this.live.destroy()
    this.tracker.stop()
    this.connection.close()
  }
}
