// The audit trail: who did what to which record, and when. An event is an `audit-event`
// resource in the store feed, so it needs no new message and works on each transport. The events
// of one record are a hash chain, so a removed or changed event shows.
import { AUDIT_TYPE, auditCanonical, auditRoom } from '@dovetail-ts/protocol'
import type {
  AuditChange,
  AuditResource,
  JsonApiDocument,
  JsonValue,
  ResourceIdentifier,
} from '@dovetail-ts/protocol'
import { MODULE_CLOCK, publishTo, randomId, roomsOf } from './module-tools'
import type { ServerClock, SnapshotProvider, User } from './options'
import { traceparentOf } from './trace'
import type { OtelApi } from './trace'

/** The part of a Dovetail server that the audit trail uses. */
export interface AuditServer<U extends User = User> {
  publish(room: string, document: JsonApiDocument): string
  snapshot(provider: SnapshotProvider<U>): () => void
}

export interface AuditPage {
  /** Only the events before this place in the list (the `seq` and id of the oldest one that the caller has). */
  before?: string
  /** Default 50. */
  limit?: number
}

/**
 * Keeps the events. With more than one process, give each trail a store that the processes
 * share, and make `append` refuse a second event with the same chain and `seq`. Each method can
 * give a promise.
 */
export interface AuditStore {
  /** The last event of the chain of a record. */
  last(target: ResourceIdentifier): AuditResource | undefined | Promise<AuditResource | undefined>
  append(event: AuditResource, rooms: readonly string[]): void | Promise<void>
  /** The events of a room, the newest first. `before` is the id of an event. */
  list(room: string, page?: AuditPage): readonly AuditResource[] | Promise<readonly AuditResource[]>
  /** Each event of the chain of a record, the oldest first. */
  chain(target: ResourceIdentifier): readonly AuditResource[] | Promise<readonly AuditResource[]>
}

/**
 * A store throws it from `append` when another process took the place of the event in the
 * chain. The trail then makes the event again at the new end of the chain.
 */
export class AuditConflict extends Error {
  constructor() {
    super('dovetail: another event has this place in the audit chain')
    this.name = 'AuditConflict'
  }
}

const chainKey = (target: ResourceIdentifier) => `${target.type}\n${target.id}`

/** The events in the memory of one process. For one process, and for tests. */
export class MemoryAuditStore implements AuditStore {
  readonly #chains = new Map<string, AuditResource[]>()
  readonly #rooms = new Map<string, AuditResource[]>()

  last(target: ResourceIdentifier): AuditResource | undefined {
    return this.#chains.get(chainKey(target))?.at(-1)
  }

  append(event: AuditResource, rooms: readonly string[]): void {
    const copy = structuredClone(event)
    const key = chainKey(event.relationships.target.data)
    this.#chains.set(key, [...(this.#chains.get(key) ?? []), copy])
    for (const room of rooms) this.#rooms.set(room, [...(this.#rooms.get(room) ?? []), copy])
  }

  list(room: string, { before, limit = 50 }: AuditPage = {}): AuditResource[] {
    const all = this.#rooms.get(room) ?? []
    const end = before === undefined ? all.length : all.findIndex(event => event.id === before)
    return structuredClone(all.slice(Math.max(0, end - limit), Math.max(0, end)).reverse())
  }

  chain(target: ResourceIdentifier): AuditResource[] {
    return structuredClone(this.#chains.get(chainKey(target)) ?? [])
  }
}

export interface AuditInit {
  /** What was done, as `updated` or `approved`. */
  action: string
  /** The record that it was done to. */
  target: ResourceIdentifier
  /** Who did it. Leave it out for the system. */
  actor?: ResourceIdentifier | null
  /** The fields that changed: the value before and the value after. */
  changes?: Record<string, AuditChange>
  /** One line for a person. */
  summary?: string
  /** More data of the app, as the IP address. Each member of the rooms reads it. */
  metadata?: Record<string, JsonValue>
  /** The rooms that get the event. Default: the audit room of the target, `audit:<type>:<id>`. */
  rooms?: string | readonly string[]
  id?: string
  /** The W3C trace context of the code that did the action. Default: the active context. */
  traceparent?: string
}

export interface AuditTrailOptions {
  store?: AuditStore
  clock?: Pick<ServerClock, 'now'>
  /** Makes the id of an event that has none. Default `crypto.randomUUID()`. */
  id?: () => string
  /**
   * The fields whose values do not go into an event: the names, or a function. The event still
   * says that the field changed. Default: a name with `password`, `secret`, `token` or `key`.
   */
  redact?: readonly string[] | ((field: string) => boolean)
  /** The newest events that a member gets when it joins a room. Default 50. 0 sends none. */
  snapshot?: number
  /** `import * as otel from '@opentelemetry/api'`: each event keeps the trace that made it. */
  otel?: Pick<OtelApi, 'context' | 'propagation'>
}

/** The result of `verify`: the chain is whole, or the first event that is wrong. */
export type AuditCheck =
  | { ok: true; count: number }
  | { ok: false; count: number; seq: number; id: string; reason: 'hash' | 'link' | 'order' }

export interface AuditTrail {
  /** Makes an event, stores it and sends it to its rooms. */
  record(init: AuditInit): Promise<AuditResource>
  /** The events of a room, the newest first, for an HTTP route that loads older events. */
  list(room: string, page?: AuditPage): Promise<readonly AuditResource[]>
  /** Checks the hash chain of a record. */
  verify(target: ResourceIdentifier): Promise<AuditCheck>
  /** Removes the snapshot provider. */
  stop(): void
}

/** The text in place of a value that does not go into an event. */
export const REDACTED = '[redacted]'

const SECRET = /password|secret|token|key/i

/** SHA-256 of the text of an event, in hex. */
export async function auditHash(event: AuditResource): Promise<string> {
  const bytes = new TextEncoder().encode(auditCanonical(event))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

/** Checks a chain, the oldest event first. */
export async function verifyAuditChain(events: readonly AuditResource[]): Promise<AuditCheck> {
  let previous: string | null = null
  for (const [index, event] of events.entries()) {
    const { seq, hash, previousHash } = event.attributes
    const wrong = (reason: 'hash' | 'link' | 'order'): AuditCheck => ({
      ok: false,
      count: events.length,
      seq,
      id: event.id,
      reason,
    })
    if (seq !== index + 1) return wrong('order')
    if (previousHash !== previous) return wrong('link')
    if ((await auditHash(event)) !== hash) return wrong('hash')
    previous = hash
  }
  return { ok: true, count: events.length }
}

/** The rule of the fields whose values do not go into an event. */
function secretRule(redact: AuditTrailOptions['redact']): (field: string) => boolean {
  if (typeof redact === 'function') return redact
  return redact ? field => redact.includes(field) : field => SECRET.test(field)
}

/** The changes of an event, with no value of a secret field. */
function safeChanges(
  changes: Record<string, AuditChange>,
  secret: (field: string) => boolean,
): Record<string, AuditChange> {
  const safe = Object.entries(changes).map(([field, change]): [string, AuditChange] => [
    field,
    secret(field) ? [REDACTED, REDACTED] : change,
  ])
  return Object.fromEntries(safe)
}

/** The place after the event `last`, or the first place of a chain. */
const placeAfter = (last: AuditResource | undefined) =>
  last
    ? { seq: last.attributes.seq + 1, previousHash: last.attributes.hash }
    : { seq: 1, previousHash: null }

/**
 * Keeps an audit trail on a Dovetail server.
 *
 *     const audit = auditTrail(server)
 *     await audit.record({
 *       action: 'updated',
 *       actor: { type: 'user', id: user.id },
 *       target: { type: 'note', id: note.id },
 *       changes: { title: ['Plan', 'Plan B'] },
 *     })
 */
export function auditTrail<U extends User = User>(
  server: AuditServer<U>,
  options: AuditTrailOptions = {},
): AuditTrail {
  const {
    store = new MemoryAuditStore(),
    clock = MODULE_CLOCK,
    id: makeId = randomId,
    snapshot = 50,
    otel,
  } = options
  const secret = secretRule(options.redact)
  /** The end of the work of each chain, so two events of one record do not get the same place. */
  const queues = new Map<string, Promise<unknown>>()

  const stopSnapshot = server.snapshot(async room => {
    if (snapshot <= 0) return null
    const newest = await store.list(room, { limit: snapshot })
    // One document, the oldest first, so a client adds them in the order of the chain.
    return newest.length ? [{ data: [...newest].reverse() }] : null
  })

  async function append(init: AuditInit, trace: string | null): Promise<AuditResource> {
    const id = init.id ?? makeId()
    for (let tries = 5; ; tries--) {
      try {
        return await link(init, id, trace)
      } catch (error) {
        if (!(error instanceof AuditConflict) || tries <= 1) throw error
      }
    }
  }

  async function link(init: AuditInit, id: string, trace: string | null): Promise<AuditResource> {
    const last = await store.last(init.target)
    const event: AuditResource = {
      type: AUDIT_TYPE,
      id,
      attributes: {
        action: init.action,
        at: new Date(clock.now()).toISOString(),
        changes: init.changes ? safeChanges(init.changes, secret) : null,
        summary: init.summary ?? null,
        metadata: init.metadata ?? {},
        ...placeAfter(last),
        hash: '',
        traceparent: trace,
      },
      relationships: {
        actor: { data: init.actor ?? null },
        target: { data: { type: init.target.type, id: init.target.id } },
      },
    }
    event.attributes.hash = await auditHash(event)
    const rooms = roomsOf(init.rooms, auditRoom(init.target))
    await store.append(event, rooms)
    publishTo(server, rooms, event)
    return event
  }

  return {
    record(init) {
      // The trace is the one of the caller, not of the event before it in the queue.
      const trace = traceparentOf(otel, init.traceparent)
      const key = chainKey(init.target)
      const work = (queues.get(key) ?? Promise.resolve()).then(() => append(init, trace))
      const settled = work.catch(() => {})
      queues.set(key, settled)
      void settled.then(() => {
        if (queues.get(key) === settled) queues.delete(key)
      })
      return work
    },
    async list(room, page) {
      return store.list(room, page)
    },
    async verify(target) {
      return verifyAuditChain(await store.chain(target))
    },
    stop() {
      stopSnapshot()
    },
  }
}
