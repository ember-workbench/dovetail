import { describe, expect, it } from 'vitest'
import type { Connection } from '@dovetail-ts/core'
import type { FeedMessage, JobAttributes, JobResource, StoreOp } from '@dovetail-ts/protocol'
import { LiveJobs, jobLabel, jobPercent } from '../src/jobs.ts'

/** The part of a connection that `LiveJobs` uses. A test sends the feeds and the resets. */
class Feeds {
  feeds = new Map<string, Set<(message: FeedMessage) => void>>()
  resets = new Map<string, Set<() => void>>()
  held: string[] = []

  onFeed(room: string, listener: (message: FeedMessage) => void): () => void {
    const set = this.feeds.get(room) ?? new Set()
    this.feeds.set(room, set.add(listener))
    return () => set.delete(listener)
  }

  onReset(room: string, listener: () => void): () => void {
    const set = this.resets.get(room) ?? new Set()
    this.resets.set(room, set.add(listener))
    return () => set.delete(listener)
  }

  retain(room: string): () => void {
    this.held.push(room)
    return () => void this.held.splice(this.held.indexOf(room), 1)
  }

  send(room: string, ...ops: StoreOp[]): void {
    for (const listener of this.feeds.get(room) ?? [])
      listener({ type: 'feed', room, cursor: 'c1', ops })
  }

  reset(room: string): void {
    for (const listener of this.resets.get(room) ?? []) listener()
  }
}

let minute = 0

/** A job. Each new job is one minute newer than the one before. */
function resource(id: string, attributes: Partial<JobAttributes> = {}) {
  return {
    type: 'job',
    id,
    attributes: {
      name: id,
      state: 'queued',
      progress: null,
      queuedAt: new Date(Date.UTC(2026, 11, 11, 12, ++minute)).toISOString(),
      ...attributes,
    },
  }
}

const upsert = (id: string, attributes: Partial<JobAttributes> = {}): StoreOp => ({
  op: 'upsert',
  document: { data: resource(id, attributes) },
})

function world(rooms: string | string[]) {
  const feeds = new Feeds()
  const live = new LiveJobs(feeds as unknown as Connection, rooms)
  return { feeds, live }
}

const ids = (jobs: readonly JobResource[]) => jobs.map(job => job.id)
const AT = '2026-12-11T12:00:00.000Z'

describe('LiveJobs', () => {
  it('holds its rooms, and has their jobs, the newest first', () => {
    const { feeds, live } = world(['exports', 'imports'])
    expect(feeds.held).toEqual(['exports', 'imports'])
    expect(live.jobs).toEqual([])
    feeds.send('exports', upsert('a'))
    feeds.send('imports', upsert('b'))
    feeds.send('other', upsert('c'))
    expect(ids(live.jobs)).toEqual(['b', 'a'])
    expect(live.get('a')?.attributes.state).toBe('queued')
    expect(live.get('none')).toBeUndefined()
  })

  it('takes one room as a string, and a feed with more than one job', () => {
    const { feeds, live } = world('exports')
    feeds.send('exports', { op: 'upsert', document: { data: [resource('a'), resource('b')] } })
    expect(ids(live.jobs)).toEqual(['b', 'a'])
  })

  it('has each change of a job, and the jobs in work and the finished jobs', () => {
    const { feeds, live } = world('exports')
    feeds.send('exports', upsert('a', { queuedAt: AT }), upsert('b'))
    feeds.send('exports', upsert('a', { queuedAt: AT, state: 'running', progress: 0.5 }))
    expect(live.get('a')?.attributes.progress).toBe(0.5)
    expect(ids(live.active)).toEqual(['b', 'a'])
    feeds.send('exports', upsert('a', { queuedAt: AT, state: 'succeeded', progress: 1 }))
    expect(ids(live.active)).toEqual(['b'])
    expect(ids(live.finished)).toEqual(['a'])
  })

  it('has one entry for a job that is in two of its rooms', () => {
    const { feeds, live } = world(['exports', 'team'])
    feeds.send('exports', upsert('a', { queuedAt: AT }))
    feeds.send('team', upsert('a', { queuedAt: AT, state: 'running' }))
    expect(live.jobs.map(job => job.attributes.state)).toEqual(['running'])
    feeds.send('exports', { op: 'delete', ref: { type: 'job', id: 'a' } })
    expect(ids(live.jobs)).toEqual(['a'])
    feeds.send('team', { op: 'delete', ref: { type: 'job', id: 'a' } })
    expect(live.jobs).toEqual([])
  })

  it('ignores other records, and a job with a state that it does not know', () => {
    const { feeds, live } = world('exports')
    feeds.send(
      'exports',
      upsert('a'),
      { op: 'upsert', document: { data: { type: 'note', id: '1', attributes: {} } } },
      { op: 'upsert', document: { data: null } },
      upsert('x', { state: 'paused' as never }),
      { op: 'delete', ref: { type: 'note', id: 'a' } },
    )
    expect(ids(live.jobs)).toEqual(['a'])
  })

  it('drops the jobs of a room on a reset join, because the server sends them again', () => {
    const { feeds, live } = world(['exports', 'team'])
    feeds.send('exports', upsert('a'), upsert('both'))
    feeds.send('team', upsert('both'), upsert('b'))
    feeds.reset('exports')
    expect(ids(live.jobs).sort()).toEqual(['b', 'both'])
    feeds.send('exports', upsert('new'))
    expect(ids(live.jobs).sort()).toEqual(['b', 'both', 'new'])
  })

  it('tells each change and each finish to its listeners', () => {
    const { feeds, live } = world('exports')
    const changes: string[] = []
    const finished: string[] = []
    live.onChange((job, previous) =>
      changes.push(`${previous?.attributes.state ?? 'none'} > ${job.attributes.state}`),
    )
    const stop = live.onFinish(job => finished.push(`${job.id} ${job.attributes.state}`))
    feeds.send('exports', upsert('a'))
    feeds.send('exports', upsert('a', { state: 'running' }))
    feeds.send('exports', upsert('a', { state: 'failed' }))
    feeds.send('exports', upsert('a', { state: 'failed' }))
    expect(changes).toEqual([
      'none > queued',
      'queued > running',
      'running > failed',
      'failed > failed',
    ])
    expect(finished).toEqual(['a failed'])
    stop()
    feeds.send('exports', upsert('b'), upsert('b', { state: 'succeeded' }))
    expect(finished).toEqual(['a failed'])
  })

  it('does not tell the finish of a job that was finished when it joined', () => {
    const { feeds, live } = world('exports')
    const finished: string[] = []
    live.onFinish(job => finished.push(job.id))
    feeds.send('exports', upsert('a', { state: 'succeeded' }))
    expect(ids(live.finished)).toEqual(['a'])
    expect(finished).toEqual([])
  })

  it('dismisses a job and the finished jobs, only in this list', () => {
    const { feeds, live } = world('exports')
    feeds.send('exports', upsert('one', { state: 'succeeded' }), upsert('two'), upsert('three'))
    const { dismiss, dismissFinished } = live
    dismiss('two')
    expect(ids(live.jobs)).toEqual(['three', 'one'])
    dismissFinished()
    expect(ids(live.jobs)).toEqual(['three'])
    feeds.send('exports', upsert('two', { state: 'running' }))
    expect(ids(live.jobs)).toEqual(['two', 'three'])
  })

  it('stops', () => {
    const { feeds, live } = world('exports')
    live.destroy()
    feeds.send('exports', upsert('a'))
    expect(live.jobs).toEqual([])
    expect(feeds.held).toEqual([])
  })
})

describe('jobPercent', () => {
  const job = (progress: number | null) =>
    ({ type: 'job', id: '1', attributes: { name: 'export', progress } }) as unknown as JobResource

  it('gives the part that is done as a whole number from 0 to 100, or null', () => {
    expect(jobPercent(job(0.256))).toBe(26)
    expect(jobPercent(job(1))).toBe(100)
    expect(jobPercent(job(0))).toBe(0)
    expect(jobPercent(job(null))).toBeNull()
  })
})

describe('jobLabel', () => {
  it('makes a name that a person reads from the kind of work', () => {
    expect(jobLabel('export')).toBe('Export')
    expect(jobLabel('nightly_report')).toBe('Nightly report')
    expect(jobLabel('scan-files')).toBe('Scan files')
    expect(jobLabel('')).toBe('')
  })
})
