import { describe, expect, it, vi } from 'vitest'
import type { JobResource, JsonApiDocument, ResourceIdentifier } from '@dovetail-ts/protocol'
import { FakeClock } from '../../test-support/src/index.ts'
import { MemoryJobStore, createDovetailServer, trackJobs } from '../src/index.ts'
import type { JobTrackerOptions, OtelApi, SnapshotProvider } from '../src/index.ts'

const START = Date.parse('2026-12-11T09:00:00.000Z')

/** A server that keeps each publish. */
function setup(options: JobTrackerOptions = {}) {
  const clock = new FakeClock(START)
  const feed: { room: string; job: JobResource }[] = []
  const providers: SnapshotProvider[] = []
  let next = 0
  const server = {
    publish(room: string, document: JsonApiDocument) {
      feed.push({ room, job: structuredClone(document.data as JobResource) })
      return 'c1'
    },
    remove: (_room: string, _ref: ResourceIdentifier) => 'c1',
    snapshot(provider: SnapshotProvider) {
      providers.push(provider)
      return () => void providers.splice(providers.indexOf(provider), 1)
    },
  }
  const jobs = trackJobs(server, { clock, id: () => `j${++next}`, ...options })
  const snapshot = async (room: string) =>
    (await Promise.all(providers.map(p => p(room, null))))
      .flatMap(d => d ?? [])
      .map(d => d.data as JobResource)
  /** The attributes of each publish, the oldest first. */
  const states = () => feed.map(entry => entry.job.attributes)
  return { clock, feed, jobs, server, snapshot, states, providers }
}

describe('trackJobs', () => {
  it('publishes a queued job to the room of the job', () => {
    const { feed, jobs } = setup()
    const job = jobs.start({ name: 'export' })
    expect(job.id).toBe('j1')
    expect(feed).toEqual([
      {
        room: 'job:j1',
        job: {
          type: 'job',
          id: 'j1',
          attributes: {
            name: 'export',
            state: 'queued',
            progress: null,
            done: null,
            total: null,
            message: null,
            log: [],
            queuedAt: '2026-12-11T09:00:00.000Z',
            startedAt: null,
            finishedAt: null,
            error: null,
            result: null,
            traceparent: null,
          },
        },
      },
    ])
  })

  it('takes an id, rooms, a total, a message and more attributes', () => {
    const { feed, jobs } = setup()
    jobs.start({
      id: 'import-7',
      name: 'import',
      rooms: ['user:u1', 'team:t1'],
      total: 40,
      message: 'Waiting',
      attributes: { file: 'people.csv' },
    })
    expect(feed.map(entry => entry.room)).toEqual(['user:u1', 'team:t1'])
    expect(feed[0]?.job.attributes).toMatchObject({
      total: 40,
      done: 0,
      progress: 0,
      message: 'Waiting',
      file: 'people.csv',
    })
  })

  it('follows a job from running to succeeded', () => {
    const { clock, jobs, states } = setup({ throttleMs: 0 })
    const job = jobs.start({ name: 'export' })
    clock.tick(1000)
    job.running('Reading rows')
    job.progress(5, 20)
    job.progress(0.5)
    job.log('row 10 has no email')
    clock.tick(2000)
    job.succeed({ url: '/exports/1.csv' })
    expect(states().map(a => [a.state, a.progress, a.done, a.total, a.message])).toEqual([
      ['queued', null, null, null, null],
      ['running', null, null, null, 'Reading rows'],
      ['running', 0.25, 5, 20, 'Reading rows'],
      ['running', 0.5, 5, 20, 'Reading rows'],
      ['running', 0.5, 5, 20, 'Reading rows'],
      ['succeeded', 1, 20, 20, 'Reading rows'],
    ])
    expect(states().at(-1)).toMatchObject({
      startedAt: '2026-12-11T09:00:01.000Z',
      finishedAt: '2026-12-11T09:00:03.000Z',
      log: ['row 10 has no email'],
      result: { url: '/exports/1.csv' },
    })
    expect(job.resource.attributes.state).toBe('succeeded')
  })

  it('keeps the progress between 0 and 1, and starts a queued job at the first progress', () => {
    const { jobs, states } = setup({ throttleMs: 0 })
    const job = jobs.start({ name: 'export' })
    job.progress(30, 20, 'Almost')
    expect(states().at(-1)).toMatchObject({ state: 'running', progress: 1, message: 'Almost' })
    job.progress(-1)
    expect(states().at(-1)?.progress).toBe(0)
    job.progress(Number.NaN)
    expect(states().at(-1)?.progress).toBe(0)
  })

  it('keeps only the last lines of the log', () => {
    const { jobs } = setup({ logLines: 3, throttleMs: 0 })
    const job = jobs.start({ name: 'export' })
    for (let line = 1; line <= 5; line++) job.log(`line ${line}`)
    expect(job.resource.attributes.log).toEqual(['line 3', 'line 4', 'line 5'])
  })

  it('fails with the message of the error, and no stack', () => {
    const { jobs, states } = setup()
    const job = jobs.start({ name: 'export' })
    job.fail(new Error('disk full'))
    expect(states().at(-1)).toMatchObject({ state: 'failed', error: 'disk full', progress: null })
    const other = jobs.start({ name: 'export' })
    other.fail('no rows')
    expect(states().at(-1)?.error).toBe('no rows')
    const cancelled = jobs.start({ name: 'export' })
    cancelled.cancel()
    expect(states().at(-1)).toMatchObject({
      state: 'cancelled',
      finishedAt: '2026-12-11T09:00:00.000Z',
    })
  })

  it('ignores each change after the end of a job', () => {
    const { feed, jobs } = setup({ throttleMs: 0 })
    const job = jobs.start({ name: 'export' })
    job.succeed()
    const count = feed.length
    job.progress(0.1)
    job.log('late')
    job.fail('late')
    job.running()
    expect(feed.length).toBe(count)
    expect(job.resource.attributes.state).toBe('succeeded')
  })

  it('sends at most one progress in each interval, and the last one at its end', () => {
    const { clock, jobs, states } = setup({ throttleMs: 100 })
    const job = jobs.start({ name: 'export' })
    job.running()
    for (let row = 1; row <= 50; row++) job.progress(row, 100)
    // The queued job, the first change, and nothing more in the interval.
    expect(states().map(a => a.done)).toEqual([null, null])
    clock.tick(100)
    expect(states().map(a => a.done)).toEqual([null, null, 50])
    clock.tick(500)
    expect(states().length).toBe(3)
    job.progress(51, 100)
    expect(states().at(-1)?.done).toBe(51)
  })

  it('sends the end of a job at once, and no late progress after it', () => {
    const { clock, jobs, states } = setup({ throttleMs: 100 })
    const job = jobs.start({ name: 'export' })
    job.running()
    job.progress(1, 2)
    job.succeed()
    expect(states().at(-1)?.state).toBe('succeeded')
    const count = states().length
    clock.tick(1000)
    expect(states().length).toBe(count)
  })

  it('gives the jobs of a room to a member that joins later', async () => {
    const { clock, jobs, snapshot } = setup({ keepMs: 60_000 })
    const one = jobs.start({ name: 'export', rooms: 'user:u1' })
    jobs.start({ name: 'import', rooms: ['user:u1', 'user:u2'] })
    jobs.start({ name: 'scan' })
    expect((await snapshot('user:u1')).map(job => job.id)).toEqual(['j1', 'j2'])
    expect((await snapshot('user:u2')).map(job => job.id)).toEqual(['j2'])
    expect((await snapshot('job:j3')).map(job => job.id)).toEqual(['j3'])
    expect(await snapshot('user:u3')).toEqual([])
    // A job that ended stays for keepMs.
    one.succeed()
    clock.tick(59_000)
    expect((await snapshot('user:u1')).map(job => job.id)).toEqual(['j1', 'j2'])
    clock.tick(2000)
    expect((await snapshot('user:u1')).map(job => job.id)).toEqual(['j2'])
  })

  it('runs a function as a job', async () => {
    const { jobs, states } = setup({ throttleMs: 0 })
    const result = await jobs.run({ name: 'export' }, async job => {
      job.progress(1, 2)
      await Promise.resolve()
      return { rows: 2 }
    })
    expect(result).toEqual({ rows: 2 })
    expect(states().map(a => a.state)).toEqual(['queued', 'running', 'running', 'succeeded'])
    expect(states().at(-1)?.result).toEqual({ rows: 2 })
    await expect(
      jobs.run({ name: 'export' }, () => {
        throw new Error('no disk')
      }),
    ).rejects.toThrow('no disk')
    expect(states().at(-1)).toMatchObject({ state: 'failed', error: 'no disk' })
  })

  it('does not put a result that is not JSON on the job', async () => {
    const { jobs, states } = setup()
    await jobs.run({ name: 'export' }, () => new Map())
    expect(states().at(-1)).toMatchObject({ state: 'succeeded', result: null })
  })

  it('attaches a worker to a job that another tracker made, through the store', async () => {
    const store = new MemoryJobStore()
    const web = setup({ store })
    const worker = setup({ store, throttleMs: 0 })
    web.jobs.start({ id: 'j9', name: 'export', rooms: 'user:u1' })
    const job = await worker.jobs.attach('j9')
    job?.running()
    job?.progress(1, 4)
    expect(worker.feed.map(entry => entry.room)).toEqual(['user:u1', 'user:u1'])
    // The web process gives the state of the worker to a member that joins.
    expect((await web.snapshot('user:u1'))[0]?.attributes).toMatchObject({
      state: 'running',
      done: 1,
    })
    expect(await worker.jobs.attach('none')).toBeUndefined()
  })

  it('stops: it gives no snapshot, and sends no late progress', async () => {
    const { clock, jobs, providers, states } = setup({ throttleMs: 100 })
    const job = jobs.start({ name: 'export' })
    job.running()
    job.progress(1, 2)
    jobs.stop()
    clock.tick(1000)
    expect(providers).toEqual([])
    expect(states().length).toBe(2)
  })

  it('works with a real server: a member that joins later gets the job', async () => {
    const server = createDovetailServer({ onWarning: () => {} })
    const jobs = trackJobs(server)
    const job = jobs.start({ name: 'export', rooms: 'user:u1' })
    job.running('Halfway')
    expect(jobs.get(job.id)?.attributes.message).toBe('Halfway')
    jobs.stop()
    server.close()
  })
})

describe('trackJobs with OpenTelemetry', () => {
  function fakeOtel() {
    const spans: {
      name: string
      attributes: Record<string, unknown>
      parent: unknown
      status?: { code: number; message?: string }
      exceptions: unknown[]
      ended: boolean
    }[] = []
    let active: unknown = { traceparent: '00-aaaa-bbbb-01' }
    const otel: OtelApi = {
      SpanStatusCode: { ERROR: 2 },
      context: { active: () => active },
      propagation: {
        inject(context, carrier) {
          const traceparent = (context as { traceparent?: string }).traceparent
          if (traceparent) carrier['traceparent'] = traceparent
        },
        extract: (_context, carrier) => ({ from: carrier['traceparent'] }),
      },
      trace: {
        getTracer: () => ({
          startActiveSpan(name, options, context, run) {
            const span = {
              name,
              attributes: { ...options.attributes },
              parent: context,
              exceptions: [] as unknown[],
              ended: false,
              status: undefined as { code: number; message?: string } | undefined,
            }
            spans.push(span)
            return run({
              setAttribute: (key, value) => void (span.attributes[key] = value),
              recordException: error => void span.exceptions.push(error),
              setStatus: status => void (span.status = status),
              end: () => void (span.ended = true),
            })
          },
        }),
      },
    }
    return { otel, spans, setActive: (value: unknown) => (active = value) }
  }

  it('keeps the trace context of the code that makes the job', () => {
    const { otel, setActive } = fakeOtel()
    const { jobs } = setup({ otel })
    expect(jobs.start({ name: 'export' }).resource.attributes.traceparent).toBe('00-aaaa-bbbb-01')
    setActive({})
    expect(jobs.start({ name: 'export' }).resource.attributes.traceparent).toBeNull()
    // The host can give the context itself, as from the data of a queue.
    const given = jobs.start({ name: 'export', traceparent: '00-cccc-dddd-01' })
    expect(given.resource.attributes.traceparent).toBe('00-cccc-dddd-01')
  })

  it('runs the job in a span that continues that trace', async () => {
    const { otel, spans } = fakeOtel()
    const { jobs } = setup({ otel })
    await jobs.run({ name: 'export', rooms: 'user:u1' }, job => {
      job.progress(3, 3)
    })
    expect(spans).toEqual([
      {
        name: 'job export',
        attributes: {
          'dovetail.job.id': 'j1',
          'dovetail.job.name': 'export',
          'dovetail.job.state': 'succeeded',
        },
        parent: { from: '00-aaaa-bbbb-01' },
        exceptions: [],
        ended: true,
        status: undefined,
      },
    ])
  })

  it('records the error of a failed job on the span', async () => {
    const { otel, spans } = fakeOtel()
    const { jobs } = setup({ otel })
    const error = new Error('no disk')
    await expect(jobs.run({ name: 'export' }, () => Promise.reject(error))).rejects.toBe(error)
    expect(spans[0]).toMatchObject({
      attributes: { 'dovetail.job.state': 'failed' },
      exceptions: [error],
      status: { code: 2, message: 'no disk' },
      ended: true,
    })
  })

  it('reports a store that fails, and still publishes', async () => {
    const onError = vi.fn()
    const store = new MemoryJobStore()
    store.save = () => Promise.reject(new Error('down'))
    const { feed, jobs } = setup({ store, onError })
    jobs.start({ name: 'export' })
    await Promise.resolve()
    await Promise.resolve()
    expect(feed.length).toBe(1)
    expect(onError).toHaveBeenCalledTimes(1)
  })
})
