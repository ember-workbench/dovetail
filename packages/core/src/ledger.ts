// The optimistic ledger (ADR 0004). A local change goes in the store at once. On an ack, the
// pending changes rebase on the new server state. On a reject, the change rolls back and the
// ledger records the error. The ledger knows only the store sink, not the store.
import type {
  JsonApiDocument,
  JsonApiError,
  Relationship,
  Resource,
  ResourceIdentifier,
  StoreOp,
} from '@dovetail-ts/protocol'

/** Where the ledger puts the state of the records: a store. `@dovetail-ts/warp-drive` has one. */
export interface StoreSink {
  /** Puts a document in the store, or removes one record. */
  apply(op: StoreOp): void
  /** The record as the store has it now. The ledger reads it before the first local change. */
  peek?(ref: ResourceIdentifier): Resource | undefined
}

/** A write that the server rejected. */
export interface LedgerError {
  /** The id of the write. */
  id: string
  op: StoreOp
  status: number
  errors: JsonApiError[]
}

interface Change {
  id: string
  op: StoreOp
}

/** The key of a record: `type:id`. */
export const keyOf = (ref: ResourceIdentifier) => `${ref.type}:${ref.id}`

/** The resources of a document: the primary data and the included resources. */
function resourcesOf(document: JsonApiDocument): Resource[] {
  const data = document.data
  return [...(Array.isArray(data) ? data : data ? [data] : []), ...(document.included ?? [])]
}

/** The records that an op changes. */
export function refsOf(op: StoreOp): ResourceIdentifier[] {
  return op.op === 'delete' ? [op.ref] : resourcesOf(op.document)
}

/** The records that an op changes or points to with a relationship. */
export function referencesOf(op: StoreOp): ResourceIdentifier[] {
  if (op.op === 'delete') return [op.ref]
  return resourcesOf(op.document).flatMap(resource => [
    resource,
    ...Object.values(resource.relationships ?? {}).flatMap(rel =>
      Array.isArray(rel.data) ? rel.data : rel.data ? [rel.data] : [],
    ),
  ])
}

/**
 * The temporary id that an ack gives a server id: `[type:temporaryId, serverId]`. It is there
 * when the write is the upsert of one resource, and the ack document has one resource of the
 * same type with another id.
 */
export function tempIdMapping(
  op: StoreOp,
  document: JsonApiDocument,
): [string, string] | undefined {
  if (op.op !== 'upsert' || Array.isArray(op.document.data) || Array.isArray(document.data)) {
    return undefined
  }
  const local = op.document.data
  const server = document.data
  if (!local || !server || local.type !== server.type || local.id === server.id) return undefined
  return [keyOf(local), server.id]
}

/** `patch` on top of `base`: the attributes and the relationships merge, field by field. */
function merge(base: Resource | null, patch: Resource): Resource {
  const result: Resource = { type: patch.type, id: patch.id }
  const attributes = { ...base?.attributes, ...patch.attributes }
  const relationships = { ...base?.relationships, ...patch.relationships }
  if (Object.keys(attributes).length > 0) result.attributes = attributes
  if (Object.keys(relationships).length > 0) result.relationships = relationships
  const links = patch.links ?? base?.links
  const meta = patch.meta ?? base?.meta
  if (links) result.links = links
  if (meta) result.meta = meta
  return result
}

/** `state` after `op`, for the record `key`. */
function step(state: Resource | null, op: StoreOp, key: string): Resource | null {
  if (op.op === 'delete') return keyOf(op.ref) === key ? null : state
  for (const resource of resourcesOf(op.document)) {
    if (keyOf(resource) === key) state = merge(state, resource)
  }
  return state
}

/**
 * Gives a copy of `op` with each temporary id changed to its server id. `map` has the key
 * `type:temporaryId` and the server id as the value.
 */
export function remapOp(op: StoreOp, map: ReadonlyMap<string, string>): StoreOp {
  const ref = <T extends ResourceIdentifier>(r: T): T => {
    const id = map.get(keyOf(r))
    return id === undefined ? r : { ...r, id }
  }
  const relationship = (rel: Relationship): Relationship => ({
    ...rel,
    data: Array.isArray(rel.data) ? rel.data.map(ref) : rel.data ? ref(rel.data) : null,
  })
  const resource = (r: Resource): Resource => {
    const result = ref(r)
    if (!r.relationships) return result
    const relationships = Object.fromEntries(
      Object.entries(r.relationships).map(([name, rel]) => [name, relationship(rel)]),
    )
    return { ...result, relationships }
  }
  if (op.op === 'delete') return { op: 'delete', ref: ref(op.ref) }
  const { data, included } = op.document
  const document: JsonApiDocument = {
    ...op.document,
    data: Array.isArray(data) ? data.map(resource) : data ? resource(data) : null,
  }
  if (included) document.included = included.map(resource)
  return { op: 'upsert', document }
}

/** A temporary id for a record that the client makes. The server gives the real id in its ack. */
export function tempId(): string {
  return `tmp-${globalThis.crypto.randomUUID()}`
}

/**
 * Keeps the local changes that the server has not answered yet, on top of the server state of
 * their records. Only the records with pending changes have a base in the ledger. The other
 * server ops go to the store as they are.
 */
export class OptimisticLedger {
  readonly #sink: StoreSink
  #base = new Map<string, Resource | null>()
  #pending: Change[] = []
  #ids = new Map<string, string>()
  #errors: LedgerError[] = []
  #listeners = new Set<() => void>()

  constructor(sink: StoreSink) {
    this.#sink = sink
  }

  /** The number of local changes that wait for an answer. */
  get pending(): number {
    return this.#pending.length
  }

  /** The writes that the server rejected, oldest first. */
  get errors(): readonly LedgerError[] {
    return this.#errors
  }

  /** The op of the pending write `id`, after the id remaps. */
  op(id: string): StoreOp | undefined {
    return this.#pending.find(change => change.id === id)?.op
  }

  /** The server id of a temporary id, or the id itself. */
  resolveId(type: string, id: string): string {
    return this.#ids.get(`${type}:${id}`) ?? id
  }

  /** The temporary ids that have a server id, as `type:temporaryId` to the server id. */
  get idMap(): ReadonlyMap<string, string> {
    return this.#ids
  }

  /**
   * The state of the records of `op` before a local change: the server state when the ledger
   * tracks the record, or else the store state. The queue keeps it for a rollback after a reload.
   */
  baseOf(op: StoreOp): Record<string, Resource | null> {
    const base: Record<string, Resource | null> = {}
    for (const ref of refsOf(remapOp(op, this.#ids))) {
      const key = keyOf(ref)
      base[key] = this.#base.has(key)
        ? (this.#base.get(key) ?? null)
        : (this.#sink.peek?.(ref) ?? null)
    }
    return base
  }

  /** Calls `listener` after each change of the pending writes or the errors. */
  onChange(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** Applies a server op (a feed op). Pending changes of the same records rebase on it. */
  receive(op: StoreOp): void {
    op = remapOp(op, this.#ids)
    const keys = refsOf(op).map(keyOf)
    if (!keys.some(key => this.#base.has(key))) {
      this.#sink.apply(op)
      return
    }
    for (const key of keys) {
      if (this.#base.has(key)) this.#base.set(key, step(this.#base.get(key) ?? null, op, key))
    }
    const tracked = keys.filter(key => this.#base.has(key))
    if (tracked.length < keys.length) this.#sink.apply(op)
    for (const key of tracked) this.#render(key)
  }

  /**
   * Applies the local change `op` of the write `id` at once, as pending. The state of each
   * record before the change comes from the store. `base` (by `type:id`, from the queue) is
   * the state for a record that the store does not have, for example after a reload.
   */
  apply(id: string, op: StoreOp, base?: Readonly<Record<string, Resource | null>>): void {
    op = remapOp(op, this.#ids)
    for (const ref of refsOf(op)) {
      const key = keyOf(ref)
      if (this.#base.has(key)) continue
      this.#base.set(key, this.#sink.peek?.(ref) ?? base?.[key] ?? null)
    }
    this.#pending.push({ id, op })
    for (const ref of refsOf(op)) this.#render(keyOf(ref))
    this.#changed()
  }

  /**
   * The server accepted the write `id`. `document` is the server state of the record, when the
   * server sent it. A new id in it maps the temporary id of the change to the server id.
   * When this ledger has no pending change `id` (the write of another tab), `document`, or
   * else `op`, applies as a server op. The server does not feed a write back to its sender.
   */
  ack(id: string, document?: JsonApiDocument, op?: StoreOp): void {
    const change = this.#take(id)
    if (!change) return this.#ackOther(document, op)
    const keys = new Set(refsOf(change.op).map(keyOf))
    const acked = new Set<string>()
    if (document) {
      this.#mapIds(change.op, document)
      for (const resource of resourcesOf(document)) {
        const key = keyOf(resource)
        this.#base.set(key, merge(this.#base.get(key) ?? null, resource))
        keys.add(key)
        acked.add(key)
      }
    }
    // A record that the ack document does not have keeps the local change.
    const local = remapOp(change.op, this.#ids)
    const kept = refsOf(local).map(keyOf)
    for (const key of kept.filter(key => !acked.has(key)))
      this.#base.set(key, step(this.#base.get(key) ?? null, local, key))
    for (const key of keys) this.#render(key)
    this.#collect()
    this.#changed()
  }

  /** The ack of a write of another tab. */
  #ackOther(document: JsonApiDocument | undefined, op: StoreOp | undefined): void {
    // Keep its new id, so a later write of this tab can use it.
    const mapping = document && op ? tempIdMapping(op, document) : undefined
    if (mapping) this.#ids.set(...mapping)
    if (document) this.receive({ op: 'upsert', document })
    else if (op) this.receive(op)
  }

  /** The server rejected the write `id`. Its change rolls back, and the error is recorded. */
  reject(id: string, status: number, errors: JsonApiError[]): void {
    const change = this.#take(id)
    if (!change) return
    this.#errors.push({ id, op: change.op, status, errors })
    for (const ref of refsOf(change.op)) this.#render(keyOf(ref))
    this.#collect()
    this.#changed()
  }

  /** Drops the pending write `id` with no error, for example a discarded write. It rolls back. */
  discard(id: string): void {
    const change = this.#take(id)
    if (!change) return
    for (const ref of refsOf(change.op)) this.#render(keyOf(ref))
    this.#collect()
    this.#changed()
  }

  /** Removes the error of the write `id` from the list. */
  dismiss(id: string): void {
    const before = this.#errors.length
    this.#errors = this.#errors.filter(error => error.id !== id)
    if (this.#errors.length !== before) this.#changed()
  }

  #take(id: string): Change | undefined {
    const index = this.#pending.findIndex(change => change.id === id)
    return index === -1 ? undefined : this.#pending.splice(index, 1)[0]
  }

  /** Maps the temporary id of a create to the id that the server gave in its ack. */
  #mapIds(op: StoreOp, document: JsonApiDocument): void {
    const mapping = tempIdMapping(op, document)
    if (!mapping) return
    const [temporary, serverId] = mapping
    this.#ids.set(temporary, serverId)
    this.#base.delete(temporary)
    const split = temporary.indexOf(':')
    this.#sink.apply({
      op: 'delete',
      ref: { type: temporary.slice(0, split), id: temporary.slice(split + 1) },
    })
    for (const change of this.#pending) change.op = remapOp(change.op, this.#ids)
  }

  /** Puts the server state of `key` with the pending changes on top in the store. */
  #render(key: string): void {
    let state = this.#base.get(key) ?? null
    for (const change of this.#pending) state = step(state, change.op, key)
    if (state) {
      this.#sink.apply({ op: 'upsert', document: { data: state } })
    } else {
      const split = key.indexOf(':')
      this.#sink.apply({
        op: 'delete',
        ref: { type: key.slice(0, split), id: key.slice(split + 1) },
      })
    }
  }

  /** Forgets the base of each record that has no pending change. */
  #collect(): void {
    const live = new Set(this.#pending.flatMap(change => refsOf(change.op).map(keyOf)))
    for (const key of [...this.#base.keys()]) if (!live.has(key)) this.#base.delete(key)
  }

  #changed(): void {
    for (const listener of [...this.#listeners]) listener()
  }
}
