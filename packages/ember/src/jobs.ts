// Live job status: the jobs of one or more rooms, with tracked state. A server tracks a job
// (`trackJobs` of `@dovetail-ts/server`, or the tracker of the Rails or Django server) and
// sends it as a `job` resource in the store feed. This reads the feed of its rooms.
import { tracked } from '@glimmer/tracking'
import type { Connection } from '@dovetail-ts/core'
import { JOB_TYPE, isFinished, isJob } from '@dovetail-ts/protocol'
import type { JobResource, StoreOp } from '@dovetail-ts/protocol'

/** The part of a job that is done, as a whole number from 0 to 100. Null when the job cannot tell. */
export function jobPercent(job: JobResource): number | null {
  const { progress } = job.attributes
  return progress === null ? null : Math.round(Math.min(Math.max(progress, 0), 1) * 100)
}

/** A name that a person reads from the kind of work: `nightly_report` gives "Nightly report". */
export function jobLabel(name: string): string {
  const words = name.replace(/[_-]+/g, ' ').trim()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

const newestFirst = (a: JobResource, b: JobResource) =>
  b.attributes.queuedAt.localeCompare(a.attributes.queuedAt) || b.id.localeCompare(a.id)

/** The jobs of rooms, live. `dovetail.jobs(owner, rooms)` of the service makes one. */
export class LiveJobs {
  /** The jobs of the rooms, the newest first. */
  @tracked jobs: readonly JobResource[] = []

  #latest = new Map<string, JobResource>()
  /** The ids of the jobs of each room. */
  #rooms = new Map<string, Set<string>>()
  #changes = new Set<(job: JobResource, previous: JobResource | undefined) => void>()
  #stops: (() => void)[] = []

  constructor(connection: Connection, rooms: string | readonly string[]) {
    for (const room of typeof rooms === 'string' ? [rooms] : rooms) {
      const ids = new Set<string>()
      this.#rooms.set(room, ids)
      this.#stops.push(
        connection.onFeed(room, message => {
          for (const op of message.ops) this.#receive(ids, op)
          this.#publish()
        }),
        // A reset join: the server sends the jobs of the room again, so the old ones go.
        connection.onReset(room, () => {
          for (const id of [...ids]) this.#forget(ids, id)
          this.#publish()
        }),
        connection.retain(room),
      )
    }
  }

  /** The jobs that are queued or running. */
  get active(): readonly JobResource[] {
    return this.jobs.filter(job => !isFinished(job.attributes.state))
  }

  /** The jobs that succeeded, failed or were cancelled. */
  get finished(): readonly JobResource[] {
    return this.jobs.filter(job => isFinished(job.attributes.state))
  }

  /** The job with this id. */
  get(id: string): JobResource | undefined {
    return this.jobs.find(job => job.id === id)
  }

  /**
   * Calls `listener` with a job after each change of it, and with the job as it was before
   * (undefined for a job that is new here). Returns a function that stops it.
   */
  onChange(listener: (job: JobResource, previous: JobResource | undefined) => void): () => void {
    this.#changes.add(listener)
    return () => this.#changes.delete(listener)
  }

  /**
   * Calls `listener` when a job that was in work here succeeds, fails or is cancelled. It does
   * not call it for a job that was finished when this joined. Returns a function that stops it.
   */
  onFinish(listener: (job: JobResource) => void): () => void {
    return this.onChange((job, previous) => {
      if (previous && !isFinished(previous.attributes.state) && isFinished(job.attributes.state))
        listener(job)
    })
  }

  /** Takes a job off this list. The server keeps it, and a later change shows it again. */
  dismiss = (id: string): void => {
    for (const ids of this.#rooms.values()) ids.delete(id)
    this.#latest.delete(id)
    this.#publish()
  }

  /** Takes each finished job off this list. Give it as `@onDismissFinished` of the job list. */
  dismissFinished = (): void => {
    for (const job of this.finished) this.dismiss(job.id)
  }

  /** Leaves the rooms and stops. */
  destroy(): void {
    for (const stop of this.#stops.splice(0)) stop()
    this.#changes.clear()
  }

  #receive(ids: Set<string>, op: StoreOp): void {
    if (op.op === 'delete') {
      if (op.ref.type === JOB_TYPE) this.#forget(ids, op.ref.id)
      return
    }
    const { data } = op.document
    for (const resource of Array.isArray(data) ? data : data ? [data] : []) {
      if (!isJob(resource)) continue
      const previous = this.#latest.get(resource.id)
      ids.add(resource.id)
      this.#latest.set(resource.id, resource)
      for (const listener of [...this.#changes]) listener(resource, previous)
    }
  }

  /** Removes a job from a room, and from the list when no other room has it. */
  #forget(ids: Set<string>, id: string): void {
    ids.delete(id)
    for (const other of this.#rooms.values()) if (other.has(id)) return
    this.#latest.delete(id)
  }

  #publish(): void {
    this.jobs = [...this.#latest.values()].sort(newestFirst)
  }
}
