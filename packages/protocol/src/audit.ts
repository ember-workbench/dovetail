// The `audit-event` resource: who did what to which record, and when. A server sends it
// through the store feed, so it needs no new message. The events of one record are a chain:
// each event has the hash of the event before it, so a removed or changed event shows.
import type { JsonValue, Resource, ResourceIdentifier } from './messages'

export const AUDIT_TYPE = 'audit-event'

/** The value of a field before and after a change. */
export type AuditChange = [before: JsonValue, after: JsonValue]

export type AuditAttributes = {
  /** What was done, as `updated` or `approved`. */
  action: string
  /** An ISO 8601 date-time. */
  at: string
  /** The fields that changed. Null for an action that changes no field. */
  changes: Record<string, AuditChange> | null
  /** One line for a person. Null when the app gives none. */
  summary: string | null
  /** More data of the app, as the IP address or the request id. */
  metadata: Record<string, JsonValue>
  /** The place of the event in the chain of its record, from 1. */
  seq: number
  /** The hash of the event before it in the chain. Null for the first event. */
  previousHash: string | null
  /** SHA-256 of the event and `previousHash`, in hex. */
  hash: string
  /** The W3C trace context of the code that made the event. */
  traceparent: string | null
}

export interface AuditResource extends Resource {
  type: typeof AUDIT_TYPE
  id: string
  attributes: AuditAttributes
  relationships: {
    /** Who did it. Null for the system. */
    actor: { data: ResourceIdentifier | null }
    /** The record that it was done to. */
    target: { data: ResourceIdentifier }
  }
}

/** The room of the audit trail of one record. */
export function auditRoom(target: ResourceIdentifier): string {
  if (!target.type || !target.id) throw new Error('dovetail: auditRoom needs a type and an id')
  return `audit:${target.type}:${target.id}`
}

/** True for a resource that is an audit event. */
export function isAuditEvent(resource: Resource): resource is AuditResource {
  const target = (resource.relationships?.['target'] as { data?: unknown } | undefined)?.data
  return (
    resource.type === AUDIT_TYPE &&
    typeof resource.attributes?.['action'] === 'string' &&
    typeof resource.attributes['at'] === 'string' &&
    typeof target === 'object' &&
    target !== null
  )
}

/**
 * The text that the hash of an event covers: JSON with sorted keys and no white space, of the
 * id, the action, the time, the actor, the target, the changes, the summary, the metadata, the
 * place and the hash before. Each server makes the same text.
 */
export function auditCanonical(event: AuditResource): string {
  const { action, at, changes, summary, metadata, seq, previousHash } = event.attributes
  return canonical({
    id: event.id,
    action,
    at,
    actor: event.relationships.actor.data,
    target: event.relationships.target.data,
    changes,
    summary,
    metadata,
    seq,
    previousHash,
  })
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`
}
