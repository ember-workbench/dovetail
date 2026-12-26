// The store feed for WarpDrive (ADR 0004): the ledger of `@dovetail-ts/core` puts server ops
// and local changes in a WarpDrive store through this sink.
import type { StoreSink } from '@dovetail-ts/core'
import type {
  JsonApiDocument,
  JsonObject,
  JsonValue,
  Relationship,
  Resource,
  ResourceIdentifier,
} from '@dovetail-ts/protocol'
import type {
  CollectionResourceDocument,
  EmptyResourceDocument,
  ExistingResourceIdentifierObject,
  ExistingResourceObject,
  InnerRelationshipDocument,
  Links,
  SingleResourceDocument,
} from '@warp-drive/core/types/spec/json-api-raw'

/**
 * The parts of a WarpDrive `Store` that the sink uses. A `Store` of `@warp-drive/core` has
 * them. `K` is the cache key type of the store.
 */
export interface FeedStore<K = unknown> {
  push(document: SingleResourceDocument): unknown
  push(document: CollectionResourceDocument): unknown
  push(document: EmptyResourceDocument): unknown
  peekRecord(type: string, id: string): unknown
  unloadRecord(record: unknown): void
  readonly cacheKeyManager?: { peekResourceKey(ref: ResourceIdentifier): K | undefined }
  readonly cache?: { peek(key: K): unknown }
}

/**
 * Changes each document before the push. This is the hook for Millwork codecs (plan M8), for
 * example to decode the attributes of a record type.
 */
export type DocumentCodec = (document: JsonApiDocument) => JsonApiDocument

export interface StoreSinkOptions {
  codec?: DocumentCodec
}

function isResource(value: unknown): value is Resource {
  if (typeof value !== 'object' || value === null) return false
  const { type, id } = value as { type?: unknown; id?: unknown }
  return typeof type === 'string' && typeof id === 'string'
}

const isObject = (value: JsonValue | undefined): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** One link, in the form that WarpDrive takes. `undefined` for a value that is not a link. */
function toLink(link: JsonValue | undefined): Links['self'] | undefined {
  if (typeof link === 'string') return link
  if (!isObject(link)) return undefined
  const { href, meta } = link
  if (typeof href !== 'string') return undefined
  return isObject(meta) ? { href, meta } : { href }
}

/** The `related` and `self` links, in the form that WarpDrive takes. Other links are dropped. */
function toLinks(links: JsonObject | undefined): Links | undefined {
  if (!links) return undefined
  const result: Links = {}
  for (const name of ['related', 'self'] as const) {
    const link = toLink(links[name])
    if (link !== undefined) result[name] = link
  }
  return result
}

function toRelationship(
  relationship: Relationship,
): InnerRelationshipDocument<ExistingResourceIdentifierObject> {
  const links = toLinks(relationship.links)
  const extra = {
    ...(relationship.meta ? { meta: relationship.meta } : {}),
    ...(links ? { links } : {}),
  }
  return Array.isArray(relationship.data)
    ? { ...extra, data: relationship.data }
    : { ...extra, data: relationship.data }
}

function toResource(resource: Resource): ExistingResourceObject {
  const links = toLinks(resource.links)
  return {
    type: resource.type,
    id: resource.id,
    ...(resource.attributes ? { attributes: resource.attributes } : {}),
    ...(resource.meta ? { meta: resource.meta } : {}),
    ...(links ? { links } : {}),
    ...(resource.relationships
      ? {
          relationships: Object.fromEntries(
            Object.entries(resource.relationships).map(([name, r]) => [name, toRelationship(r)]),
          ),
        }
      : {}),
  }
}

/** Pushes a protocol document with the `store.push` overload that fits its data. */
function push<K>(store: FeedStore<K>, document: JsonApiDocument): void {
  const extra = {
    ...(document.included ? { included: document.included.map(toResource) } : {}),
    ...(document.meta ? { meta: document.meta } : {}),
  }
  const data = document.data
  if (data === null) store.push({ ...extra, data: null })
  else if (Array.isArray(data)) store.push({ ...extra, data: data.map(toResource) })
  else store.push({ ...extra, data: toResource(data) })
}

/**
 * A store sink on a WarpDrive store: an upsert is `store.push`, and a delete unloads the
 * record. `peek` reads the cached resource, so a rollback can put back a loaded record.
 */
export function storeSink<K>(store: FeedStore<K>, options: StoreSinkOptions = {}): StoreSink {
  const codec = options.codec
  return {
    apply(op) {
      if (op.op === 'upsert') {
        push(store, codec ? codec(op.document) : op.document)
        return
      }
      const record = store.peekRecord(op.ref.type, op.ref.id)
      if (record !== null && record !== undefined) store.unloadRecord(record)
    },
    peek(ref) {
      const key = store.cacheKeyManager?.peekResourceKey(ref)
      if (key === undefined) return undefined
      const resource = store.cache?.peek(key)
      return isResource(resource) ? resource : undefined
    },
  }
}
