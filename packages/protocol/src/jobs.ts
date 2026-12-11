// The `job` resource: the live status of work that a server does for a long time, as an export,
// an import or a scan. A server sends it through the store feed, so it needs no new message.
import type { JsonValue, Resource } from './messages'

export const JOB_TYPE = 'job'

export const JOB_STATES = ['queued', 'running', 'succeeded', 'failed', 'cancelled'] as const
export type JobState = (typeof JOB_STATES)[number]

export interface JobAttributes {
  /** The kind of work, as `export`. Not a secret: each member of the room reads it. */
  name: string
  state: JobState
  /** The part that is done, from 0 to 1. Null when the job cannot tell. */
  progress: number | null
  /** The units that are done and the units in all, as rows. Null when the job does not count. */
  done: number | null
  total: number | null
  /** One line for the user about the step in work. */
  message: string | null
  /** The last lines of the log, the oldest first. */
  log: string[]
  queuedAt: string
  startedAt: string | null
  finishedAt: string | null
  /** The message of the error of a failed job. */
  error: string | null
  /** The result of a job that succeeded, as the URL of an export. */
  result: JsonValue
  /** The W3C trace context of the code that made the job, so the worker continues its trace. */
  traceparent: string | null
}

export interface JobResource extends Resource {
  type: typeof JOB_TYPE
  id: string
  attributes: JobAttributes & Record<string, JsonValue>
}

/** The default room of a job: only the status of this job goes there. */
export function jobRoom(id: string): string {
  if (!id) throw new Error('dovetail: jobRoom needs a job id')
  return `job:${id}`
}

/** True for a state that ends a job. */
export function isFinished(state: JobState): boolean {
  return state === 'succeeded' || state === 'failed' || state === 'cancelled'
}

/** True for a resource that is a job with a state that this version knows. */
export function isJob(resource: Resource): resource is JobResource {
  const state = resource.attributes?.['state']
  return resource.type === JOB_TYPE && JOB_STATES.some(known => known === state)
}
