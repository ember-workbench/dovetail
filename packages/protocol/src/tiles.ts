// The `tile` resource: one number of a live dashboard, as "Orders today: 120". A server sends
// it through the store feed, so the members of the room of a dashboard see each new value.
import type { Resource } from './messages'

export const TILE_TYPE = 'tile'

/** The state of the value: in order, a warning, or a problem. */
export const TILE_STATUSES = ['ok', 'warn', 'critical'] as const
export type TileStatus = (typeof TILE_STATUSES)[number]

/** The most points of the series of a tile. */
export const MAX_TILE_SERIES = 120

export type TileAttributes = {
  /** The name of the number, as "Orders today". */
  label: string
  /** The number, or a short text as "Open". Null while the server has no value. */
  value: number | string | null
  /** The unit after the value, as "ms" or "%". */
  unit: string | null
  /** One more line for a person, as "The last 24 hours". */
  description: string | null
  /** The value to compare with, as the value of the day before. */
  previous: number | null
  /** The last values, the oldest first, for a small chart. */
  series: number[]
  status: TileStatus | null
  /** The place of the tile in its dashboard: the smallest number is first. */
  position: number
  /** An ISO 8601 date-time. */
  updatedAt: string
}

export interface TileResource extends Resource {
  type: typeof TILE_TYPE
  id: string
  attributes: TileAttributes
}

/** The room of a dashboard: its tiles go there. */
export function tileRoom(dashboard: string): string {
  if (!dashboard) throw new Error('dovetail: tileRoom needs a dashboard name')
  return `dashboard:${dashboard}`
}

/** True for a resource that is a tile with a label, a value and a status that this version knows. */
export function isTile(resource: Resource): resource is TileResource {
  const attributes = resource.attributes
  if (resource.type !== TILE_TYPE || typeof attributes?.['label'] !== 'string') return false
  const value = attributes['value']
  if (value !== null && typeof value !== 'number' && typeof value !== 'string') return false
  const status = attributes['status'] ?? null
  return status === null || TILE_STATUSES.some(known => known === status)
}

export interface TileDelta {
  /** The value minus the value before. */
  change: number
  /** The change as a percentage of the value before. Null when the value before is 0. */
  percent: number | null
  direction: 'up' | 'down' | 'flat'
}

/** The change of a tile from its `previous` value. Null when one of the two is not a number. */
export function tileDelta(tile: TileResource): TileDelta | null {
  const { value, previous } = tile.attributes
  if (typeof value !== 'number' || typeof previous !== 'number') return null
  const change = value - previous
  return {
    change,
    percent: previous === 0 ? null : (change / Math.abs(previous)) * 100,
    direction: change > 0 ? 'up' : change < 0 ? 'down' : 'flat',
  }
}
