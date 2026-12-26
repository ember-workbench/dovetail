// The `record-lock` resource: who edits a record now. A server sends it through the store feed,
// so it needs no new message. A client asks for a lock with an HTTP request.
import type { Resource, ResourceIdentifier } from './messages'

export const LOCK_TYPE = 'record-lock'

/** What a client asks: take or renew the lock, give it back, or take it from its holder. */
export const LOCK_ACTIONS = ['acquire', 'release', 'take-over'] as const
export type LockAction = (typeof LOCK_ACTIONS)[number]

export type LockAttributes = {
  /** An ISO 8601 date-time: when the holder got the lock. */
  acquiredAt: string
  /** An ISO 8601 date-time: when the lock ends, unless the holder renews it. */
  expiresAt: string
  /** The time in ms from the send of the resource to the end of the lock. */
  ttl: number
  /** The name of the holder, for a person. Null when the server has none. */
  holderName: string | null
  /** The W3C trace context of the request that took the lock. */
  traceparent: string | null
}

export interface LockResource extends Resource {
  type: typeof LOCK_TYPE
  /** The type and the id of the record, as `note:1`. */
  id: string
  attributes: LockAttributes
  relationships: {
    /** The user that has the lock. */
    holder: { data: ResourceIdentifier }
    /** The record that is locked. */
    target: { data: ResourceIdentifier }
  }
}

/** The id of the lock of a record: `<type>:<id>`. */
export function lockId(target: ResourceIdentifier): string {
  if (!target.type || !target.id) throw new Error('dovetail: a lock needs a type and an id')
  return `${target.type}:${target.id}`
}

/** The room of the lock of one record. */
export function lockRoom(target: ResourceIdentifier): string {
  return `lock:${lockId(target)}`
}

/** True for a resource that is a record lock. */
export function isLock(resource: Resource): resource is LockResource {
  const holder = (resource.relationships?.['holder'] as { data?: unknown } | undefined)?.data
  return (
    resource.type === LOCK_TYPE &&
    typeof resource.attributes?.['expiresAt'] === 'string' &&
    typeof resource.attributes['ttl'] === 'number' &&
    typeof holder === 'object' &&
    holder !== null &&
    !Array.isArray(holder)
  )
}
