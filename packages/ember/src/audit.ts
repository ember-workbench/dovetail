// The audit trail of one or more rooms, with tracked state. A server records the events
// (`auditTrail` of `@dovetail-ts/server`, or the trail of the Rails or Django server) and sends
// each one as an `audit-event` resource in the store feed. This reads the feed of its rooms.
import { tracked } from '@glimmer/tracking'
import type { Connection } from '@dovetail-ts/core'
import { auditCanonical, isAuditEvent } from '@dovetail-ts/protocol'
import type { AuditResource, JsonValue, StoreOp } from '@dovetail-ts/protocol'
import { resourcesOf } from './-private/feed.ts'

/** One changed field of an event. */
export interface AuditFieldChange {
  field: string
  before: JsonValue
  after: JsonValue
}

/** The changed fields of an event, in the order of the event. */
export function auditChanges(event: AuditResource): AuditFieldChange[] {
  return Object.entries(event.attributes.changes ?? {}).map(([field, [before, after]]) => ({
    field,
    before,
    after,
  }))
}

/** A value of a change as text: a string as it is, other values as JSON, and `empty` for none. */
export function auditValue(value: JsonValue, empty = '—'): string {
  if (value === null || value === '') return empty
  return typeof value === 'string' ? value : JSON.stringify(value)
}

const newestFirst = (a: AuditResource, b: AuditResource) =>
  b.attributes.at.localeCompare(a.attributes.at) ||
  b.attributes.seq - a.attributes.seq ||
  b.id.localeCompare(a.id)

async function hashOf(event: AuditResource): Promise<string> {
  const bytes = new TextEncoder().encode(auditCanonical(event))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

/** The events of each record, in the order of their numbers. */
function chainsOf(events: readonly AuditResource[]): AuditResource[][] {
  const chains = new Map<string, AuditResource[]>()
  for (const event of events) {
    const { type, id } = event.relationships.target.data
    const key = `${type}\n${id}`
    chains.set(key, [...(chains.get(key) ?? []), event])
  }
  return [...chains.values()].map(chain =>
    chain.sort((a, b) => a.attributes.seq - b.attributes.seq),
  )
}

/** True when an event does not agree with the event before it in its chain. */
function breaksChain(before: AuditResource | undefined, event: AuditResource): boolean {
  if (!before) return false
  const step = event.attributes.seq - before.attributes.seq
  if (step === 0) return true
  return step === 1 && before.attributes.hash !== event.attributes.previousHash
}

/**
 * Checks events in the browser: the hash of each event, and the link of each event to the one
 * before it when both are there. Gives the ids of the events that are wrong. It checks only the
 * events that it gets, so an empty result does not say that no event is missing at the ends.
 */
export async function checkAuditEvents(events: readonly AuditResource[]): Promise<string[]> {
  const wrong: string[] = []
  for (const chain of chainsOf(events)) {
    for (const [index, event] of chain.entries()) {
      if (breaksChain(chain[index - 1], event) || (await hashOf(event)) !== event.attributes.hash)
        wrong.push(event.id)
    }
  }
  return wrong
}

/** The audit events of rooms, live. `dovetail.audit(owner, rooms)` of the service makes one. */
export class LiveAudit {
  /** The events of the rooms, the newest first. */
  @tracked events: readonly AuditResource[] = []
  /** The ids of the events that `check()` found wrong. */
  @tracked broken: readonly string[] = []

  #byId = new Map<string, AuditResource>()
  #listeners = new Set<(event: AuditResource) => void>()
  #stops: (() => void)[] = []

  constructor(connection: Connection, rooms: string | readonly string[]) {
    for (const room of typeof rooms === 'string' ? [rooms] : rooms) {
      this.#stops.push(
        connection.onFeed(room, message => {
          for (const op of message.ops) this.#receive(op)
          this.#publish()
        }),
        connection.retain(room),
      )
    }
  }

  /** The oldest event that is here. Give its id as `before` to the route that loads older ones. */
  get oldest(): AuditResource | undefined {
    return this.events.at(-1)
  }

  /** Adds events from another source, as a page of older events from the API of the app. */
  add = (events: readonly AuditResource[]): void => {
    for (const event of events) if (isAuditEvent(event)) this.#byId.set(event.id, event)
    this.#publish()
  }

  /** Calls `listener` for each new event of the live feed. Returns a function that stops it. */
  onEvent(listener: (event: AuditResource) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** Checks the events that are here (`checkAuditEvents`), and sets `broken`. */
  check = async (): Promise<readonly string[]> => {
    this.broken = await checkAuditEvents(this.events)
    return this.broken
  }

  /** Leaves the rooms and stops. */
  destroy(): void {
    for (const stop of this.#stops.splice(0)) stop()
    this.#listeners.clear()
  }

  #receive(op: StoreOp): void {
    // An audit trail only grows: a delete of an event is not a change that it takes.
    if (op.op !== 'upsert') return
    for (const resource of resourcesOf(op.document.data)) {
      if (!isAuditEvent(resource)) continue
      const known = this.#byId.has(resource.id)
      this.#byId.set(resource.id, resource)
      if (!known) for (const listener of [...this.#listeners]) listener(resource)
    }
  }

  #publish(): void {
    this.events = [...this.#byId.values()].sort(newestFirst)
  }
}
