// Records: JSON objects by id in one shared map, with a rank for the order and a parent for trees
// (ADR 0032). The model uses only SharedMap, so it works on each engine.
import { compareRanks, rankBetween } from './rank'
import type { DocHandle, JsonObject, JsonValue, SharedMap } from './engine'

/** One record. `parent` is the id of the record that contains it, or null for the root. */
export interface DocRecord extends JsonObject {
  id: string
  rank: string
  parent: string | null
}

/** The fields of a new record. `rank` and `parent` come from the place. */
export type NewRecord = { id: string } & { [field: string]: JsonValue }

/**
 * Where a record goes: under `parent` (the root when absent), after the record `after` or before
 * the record `before`. With neither, the record goes to the end of the parent.
 */
export interface Place {
  parent?: string | null
  after?: string
  before?: string
}

function isRecord(key: string, value: JsonValue | undefined): value is DocRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  return (
    value.id === key &&
    typeof value.rank === 'string' &&
    (value.parent === null || typeof value.parent === 'string')
  )
}

function byRank(a: DocRecord, b: DocRecord): number {
  return compareRanks(a.rank, b.rank) || compareRanks(a.id, b.id)
}

/** The records in the map of a document. */
export class Records {
  constructor(readonly map: SharedMap) {}

  /** The record `id`, or undefined. A map value that is not a record is ignored. */
  get(id: string): DocRecord | undefined {
    const value = this.map.get(id)
    return isRecord(id, value) ? value : undefined
  }

  /** All records, in no fixed order. */
  all(): DocRecord[] {
    return this.map.entries().flatMap(([key, value]) => (isRecord(key, value) ? [value] : []))
  }

  /**
   * The parent that a client shows for `id`. A record with a deleted parent shows under the
   * root. In a parent loop, the record with the smallest id shows under the root.
   */
  parentOf(id: string): string | null {
    return this.parents().get(id) ?? null
  }

  /** The records that show under `parent` (null: the root), by rank, then by id. */
  children(parent: string | null): DocRecord[] {
    const parents = this.parents()
    return this.all()
      .filter(record => parents.get(record.id) === parent)
      .sort(byRank)
  }

  /** Adds a record at `place`. Throws when the id exists. */
  put(record: NewRecord, place: Place = {}, origin?: unknown): DocRecord {
    if (this.get(record.id)) throw new Error(`A record with the id "${record.id}" exists.`)
    const value: DocRecord = { ...record, ...this.at(place, record.id) }
    this.map.set(record.id, value, origin)
    return value
  }

  /** Changes fields of the record `id`. The id, rank and parent do not change. */
  patch(id: string, fields: JsonObject, origin?: unknown): DocRecord {
    const current = this.require(id)
    const value: DocRecord = {
      ...current,
      ...fields,
      id,
      rank: current.rank,
      parent: current.parent,
    }
    this.map.set(id, value, origin)
    return value
  }

  /** Moves the record `id` to `place`. */
  move(id: string, place: Place, origin?: unknown): DocRecord {
    const value: DocRecord = { ...this.require(id), ...this.at(place, id) }
    this.map.set(id, value, origin)
    return value
  }

  /** Removes the record `id`. Its children show under the root until a person moves them. */
  remove(id: string, origin?: unknown): void {
    this.require(id)
    this.map.delete(id, origin)
  }

  /** Calls `listener` with the changed ids, for local and merged changes. */
  onChange(listener: (ids: string[], origin: unknown) => void): () => void {
    return this.map.onChange(listener)
  }

  private require(id: string): DocRecord {
    const record = this.get(id)
    if (!record) throw new Error(`There is no record with the id "${id}".`)
    return record
  }

  /** The rank and parent of a place, for the record `self`. */
  private at(place: Place, self: string): { rank: string; parent: string | null } {
    const anchorId = place.after ?? place.before
    const anchor = anchorId === undefined ? undefined : this.require(anchorId)
    const parent = anchor ? this.parentOf(anchor.id) : (place.parent ?? null)
    const siblings = this.children(parent).filter(record => record.id !== self)
    const index = anchor
      ? siblings.findIndex(record => record.id === anchor.id) + (place.after ? 1 : 0)
      : siblings.length
    // Two peers can give two records the same rank. There is no rank between equal ranks, so
    // the record goes after all records with the rank before it.
    const before = siblings[index - 1]?.rank
    let next = index
    while (before !== undefined && next < siblings.length && siblings[next]!.rank <= before) next++
    return { rank: rankBetween(before, siblings[next]?.rank), parent }
  }

  /** The parent that a client shows for each record (the read rule of ADR 0032). */
  private parents(): Map<string, string | null> {
    const records = this.all()
    const live = new Set(records.map(record => record.id))
    const parents = new Map<string, string | null>()
    for (const record of records) {
      parents.set(
        record.id,
        record.parent !== null && live.has(record.parent) ? record.parent : null,
      )
    }
    // Each record has one parent, so each loop is a cycle of a functional graph. Break each cycle
    // at its smallest id. The cycles do not share records, so the order of the walk does not
    // change the result.
    const done = new Set<string>()
    for (const start of [...live].sort(compareRanks)) {
      const path: string[] = []
      const onPath = new Set<string>()
      let id: string | null = start
      while (id !== null && !done.has(id) && !onPath.has(id)) {
        path.push(id)
        onPath.add(id)
        id = parents.get(id) ?? null
      }
      if (id !== null && onPath.has(id)) {
        const cycle = path.slice(path.indexOf(id))
        parents.set(cycle.sort(compareRanks)[0]!, null)
      }
      for (const visited of path) done.add(visited)
    }
    return parents
  }
}

/** The records in the map `name` of `handle`. */
export function records(handle: DocHandle, name: string): Records {
  return new Records(handle.map(name))
}
