// Live dashboard tiles: the tiles of one or more rooms, with tracked state. A server sets a
// tile (`tiles` of `@dovetail-ts/server`, or the board of the Rails or Django server) and sends
// it as a `tile` resource in the store feed. This reads the feed of its rooms.
import { tracked } from '@glimmer/tracking'
import type { Connection } from '@dovetail-ts/core'
import { TILE_TYPE, isTile } from '@dovetail-ts/protocol'
import type { StoreOp, TileResource } from '@dovetail-ts/protocol'

/**
 * The value of a tile for a person: a number with grouped digits and two decimal places at
 * most, a text as it is, and a dash for no value. `locale`: the default is that of the browser.
 */
export function formatTileValue(value: number | string | null, locale?: string): string {
  if (value === null) return '–'
  if (typeof value === 'string') return value
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value)
}

const round = (value: number) => Math.round(value * 100) / 100

/**
 * The `points` of an SVG polyline for a series, in a box of `width` by `height`: the oldest
 * value is at the left, and the largest value is at the top. Empty for less than two points.
 */
export function sparkline(series: readonly number[], width: number, height: number): string {
  const values = series.filter(value => Number.isFinite(value))
  if (values.length < 2) return ''
  const low = Math.min(...values)
  const span = Math.max(...values) - low
  const step = width / (values.length - 1)
  return values
    .map((value, index) => {
      const y = span === 0 ? height / 2 : height - ((value - low) / span) * height
      return `${round(index * step)},${round(y)}`
    })
    .join(' ')
}

const inOrder = (a: TileResource, b: TileResource) =>
  a.attributes.position - b.attributes.position || a.id.localeCompare(b.id)

/** The tiles of rooms, live. `dovetail.tiles(owner, rooms)` of the service makes one. */
export class LiveTiles {
  /** The tiles of the rooms, in the order of the dashboard. */
  @tracked tiles: readonly TileResource[] = []

  #latest = new Map<string, TileResource>()
  /** The ids of the tiles of each room. */
  #rooms = new Map<string, Set<string>>()
  #stops: (() => void)[] = []

  constructor(connection: Connection, rooms: string | readonly string[]) {
    for (const room of typeof rooms === 'string' ? [rooms] : rooms) {
      const ids = new Set<string>()
      this.#rooms.set(room, ids)
      this.#stops.push(
        connection.onFeed(room, message => {
          for (const op of message.ops) this.#receive(ids, op)
          this.#publish()
        }),
        // A reset join: the server sends the tiles of the room again, so the old ones go.
        connection.onReset(room, () => {
          for (const id of [...ids]) this.#forget(ids, id)
          this.#publish()
        }),
        connection.retain(room),
      )
    }
  }

  /** The tile with this id. */
  get(id: string): TileResource | undefined {
    return this.tiles.find(tile => tile.id === id)
  }

  /** Leaves the rooms and stops. */
  destroy(): void {
    for (const stop of this.#stops.splice(0)) stop()
  }

  #receive(ids: Set<string>, op: StoreOp): void {
    if (op.op === 'delete') {
      if (op.ref.type === TILE_TYPE) this.#forget(ids, op.ref.id)
      return
    }
    const { data } = op.document
    for (const resource of Array.isArray(data) ? data : data ? [data] : []) {
      if (!isTile(resource)) continue
      ids.add(resource.id)
      this.#latest.set(resource.id, resource)
    }
  }

  /** Removes a tile from a room, and from the list when no other room has it. */
  #forget(ids: Set<string>, id: string): void {
    ids.delete(id)
    for (const other of this.#rooms.values()) if (other.has(id)) return
    this.#latest.delete(id)
  }

  #publish(): void {
    this.tiles = [...this.#latest.values()].sort(inOrder)
  }
}
