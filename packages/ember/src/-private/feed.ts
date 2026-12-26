import type { Resource } from '@dovetail-ts/protocol'

/** The resources of the `data` of a JSON:API document: one, many or none. */
export function resourcesOf(data: Resource | Resource[] | null | undefined): Resource[] {
  if (Array.isArray(data)) return data
  return data ? [data] : []
}
