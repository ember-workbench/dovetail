import type { JsonApiDocument, Resource } from '@dovetail-ts/protocol'

/** The primary resources of a document, as a list. */
export function resourcesOf({ data }: JsonApiDocument): Resource[] {
  if (!data) return []
  return Array.isArray(data) ? data : [data]
}
