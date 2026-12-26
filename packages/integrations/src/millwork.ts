// The Millwork binding (ADR 0004). `millworkCodec` is a `DocumentCodec` for
// `storeSink(store, { codec })`: it runs Millwork codecs on the attributes of each pushed
// document, so the store gets valid raw values in one wire form. `rollbackShapes` rolls back
// the Millwork shapes of a record when the server rejects a write to it.
import type { OptimisticLedger } from '@dovetail-ts/core'
import type {
  JsonApiDocument,
  JsonObject,
  JsonValue,
  Resource,
  ResourceIdentifier,
  StoreOp,
} from '@dovetail-ts/protocol'
import type { AnyCodec, Tracked } from '@millwork-ts/core'
import { resourcesOf } from './resources'

/** The `codec` option of `storeSink` of `@dovetail-ts/warp-drive`. */
export type DocumentCodec = (document: JsonApiDocument) => JsonApiDocument

/** A Millwork codec, or a codec with its options: `[money, { wire: 'decimal' }]`. */
export type FieldCodec = AnyCodec | readonly [AnyCodec, unknown]

/** The codecs of the attributes, by record type and attribute name. */
export type CodecMap = Readonly<Record<string, Readonly<Record<string, FieldCodec>>>>

/**
 * A `DocumentCodec` that runs `codec.serialize(codec.hydrate(raw))` on each listed attribute of
 * each resource (data and included). The store then gets one wire form. A value that is not
 * valid becomes null, and Millwork reports it to `onInvalid`. The result does not change when
 * the codec runs on it again, so the ledger can push a rollback through it.
 */
export function millworkCodec(map: CodecMap): DocumentCodec {
  const resource = (r: Resource): Resource => {
    const fields = map[r.type]
    if (!fields || !r.attributes) return r
    const attributes: JsonObject = { ...r.attributes }
    for (const [name, spec] of Object.entries(fields)) {
      if (!(name in attributes)) continue
      const [codec, options] = Array.isArray(spec) ? spec : [spec as AnyCodec, undefined]
      // A codec gives JSON from `serialize`: that is its wire form.
      attributes[name] = codec.serialize(
        codec.hydrate(attributes[name], options),
        options,
      ) as JsonValue
    }
    return { ...r, attributes }
  }
  return document => {
    const data = document.data
    return {
      ...document,
      data: Array.isArray(data) ? data.map(resource) : data ? resource(data) : data,
      ...(document.included ? { included: document.included.map(resource) } : {}),
    }
  }
}

/** The records that an op changes. */
function refsOf(op: StoreOp): ResourceIdentifier[] {
  if (op.op === 'delete') return [op.ref]
  return [...resourcesOf(op.document), ...(op.document.included ?? [])]
}

/**
 * Rolls back the Millwork shapes of each record of a write that the server rejects. The ledger
 * puts the server state back in the store, but a shape keeps the local edit of the user over
 * it. `shapesOf(ref)` gives the shapes (or shape arrays) of a record that the app shows, for
 * example the shape fields of a `checkout` copy. Give it `sync.ledger`. Returns a function that
 * stops it.
 */
export function rollbackShapes(
  ledger: Pick<OptimisticLedger, 'errors' | 'onChange'>,
  shapesOf: (ref: ResourceIdentifier) => Iterable<Pick<Tracked, 'rollback'>>,
): () => void {
  // The ids of the errors now. A retry dismisses an error and can get one with the same id.
  let seen = new Set(ledger.errors.map(error => error.id))
  return ledger.onChange(() => {
    const errors = ledger.errors
    for (const error of errors) {
      if (seen.has(error.id)) continue
      for (const ref of refsOf(error.op)) for (const shape of shapesOf(ref)) shape.rollback()
    }
    seen = new Set(errors.map(error => error.id))
  })
}
