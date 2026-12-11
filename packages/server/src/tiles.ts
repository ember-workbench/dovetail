// Live dashboard tiles: a server sends the numbers of a dashboard to the members of its room.
// A tile is a `tile` resource in the store feed, so it needs no new message and works on each
// transport. The app gives each value: the module does not read a database or a metric.
import { MAX_TILE_SERIES, TILE_STATUSES, TILE_TYPE, tileRoom } from '@dovetail-ts/protocol'
import type {
  JsonApiDocument,
  ResourceIdentifier,
  TileResource,
  TileStatus,
} from '@dovetail-ts/protocol'
import type { ServerClock, SnapshotProvider, User } from './server'

/** The part of a Dovetail server that the tiles use. */
export interface TileServer<U extends User = User> {
  publish(room: string, document: JsonApiDocument): string
  remove(room: string, ref: ResourceIdentifier): string
  snapshot(provider: SnapshotProvider<U>): () => void
}

/**
 * The metrics part of the OpenTelemetry API, as far as the tiles use it. Give the module
 * itself: `import * as otel from '@opentelemetry/api'`. With no SDK, each call does nothing.
 */
export interface OtelMetricsApi {
  metrics: {
    getMeter(name: string): {
      createGauge(
        name: string,
        options?: { description?: string },
      ): { record(value: number, attributes?: Record<string, string>): void }
    }
  }
}

/** A tile in a store: the resource and its rooms. */
export interface StoredTile {
  tile: TileResource
  rooms: readonly string[]
}

/**
 * Keeps the tiles for the members that join later. With more than one process, give each board
 * a store that the processes share. Each method can give a promise.
 */
export interface TileStore {
  save(entry: StoredTile): void | Promise<void>
  load(id: string): StoredTile | undefined | Promise<StoredTile | undefined>
  /** The tiles of a room. */
  list(room: string): readonly TileResource[] | Promise<readonly TileResource[]>
  delete(id: string): void | Promise<void>
}

/** The tiles in the memory of one process. For one process, and for tests. */
export class MemoryTileStore implements TileStore {
  readonly #tiles = new Map<string, StoredTile>()

  save(entry: StoredTile): void {
    this.#tiles.set(entry.tile.id, structuredClone(entry))
  }

  load(id: string): StoredTile | undefined {
    const entry = this.#tiles.get(id)
    return entry && structuredClone(entry)
  }

  list(room: string): TileResource[] {
    return [...this.#tiles.values()]
      .filter(entry => entry.rooms.includes(room))
      .map(entry => structuredClone(entry.tile))
  }

  delete(id: string): void {
    this.#tiles.delete(id)
  }
}

export interface TilesOptions {
  store?: TileStore
  clock?: ServerClock
  /**
   * The shortest time in milliseconds between two messages of one tile. A value that changes
   * more often goes out at the end of the interval. Default 1000.
   */
  throttleMs?: number
  /** The most points of the series of a tile. Default 60, and 120 at most. */
  maxSeries?: number
  /** The OpenTelemetry API. With it, each number is also a point of the gauge `dovetail.tile.value`. */
  otel?: OtelMetricsApi
  /** Gets an error of the store. */
  onError?: (error: unknown) => void
}

export interface TileInit {
  /** The name of the dashboard: the tile goes to the room `dashboard:<name>`. */
  dashboard?: string
  /** The rooms that get the tile, in place of `dashboard`. A new tile needs one of the two. */
  rooms?: string | readonly string[]
  /** The name of the number. A new tile needs it. */
  label?: string
  /** The number, or a short text. Null for no value. */
  value?: number | string | null
  unit?: string | null
  description?: string | null
  /** The value to compare with, as the value of the day before. */
  previous?: number | null
  status?: TileStatus | null
  /** The place in the dashboard: the smallest number is first. */
  position?: number
  /** False keeps this value out of the series. */
  sample?: boolean
}

export interface Tiles {
  /**
   * Makes a tile, or changes one: a later call gives only what changes. Each number is a new
   * point of the series.
   */
  set(id: string, init: TileInit): Promise<TileResource>
  /** Adds `by` (default 1) to the number of a tile. Undefined when there is no such tile. */
  increment(id: string, by?: number): Promise<TileResource | undefined>
  /** Takes a tile off its rooms. False when there is no such tile. */
  remove(id: string): Promise<boolean>
  get(id: string): Promise<TileResource | undefined>
  /** The tiles of a room, in the order of the dashboard. */
  list(room: string): Promise<TileResource[]>
  /** Sends the changes that wait for the end of their interval, now. */
  flush(): void
  /** Removes the snapshot provider and stops the timers. */
  stop(): void
}

const REAL_CLOCK: ServerClock = {
  now: () => Date.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: id => clearTimeout(id as ReturnType<typeof setTimeout>),
}

const inOrder = (a: TileResource, b: TileResource) =>
  a.attributes.position - b.attributes.position || a.id.localeCompare(b.id)

/**
 * The live tiles of a Dovetail server.
 *
 *     const board = tiles(server)
 *     await board.set('orders', { dashboard: 'sales', label: 'Orders today', value: 120 })
 *     await board.increment('orders')
 */
export function tiles<U extends User = User>(
  server: TileServer<U>,
  options: TilesOptions = {},
): Tiles {
  const clock = options.clock ?? REAL_CLOCK
  const store = options.store ?? new MemoryTileStore()
  const throttleMs = options.throttleMs ?? 1_000
  const maxSeries = Math.min(Math.max(options.maxSeries ?? 60, 0), MAX_TILE_SERIES)
  const gauge = options.otel?.metrics
    .getMeter('dovetail')
    .createGauge('dovetail.tile.value', { description: 'The value of a dashboard tile' })
  /** For each tile: the time of its last message, and the message that waits. */
  const sent = new Map<string, { at: number; timer?: unknown; waiting?: StoredTile }>()
  let stopped = false

  const stopSnapshot = server.snapshot(async room =>
    [...(await store.list(room))].sort(inOrder).map(tile => ({ data: tile })),
  )

  const publish = (entry: StoredTile) => {
    const state = sent.get(entry.tile.id) ?? { at: Number.NEGATIVE_INFINITY }
    sent.set(entry.tile.id, state)
    if (state.timer !== undefined) clock.clearTimeout(state.timer)
    state.timer = undefined
    state.waiting = undefined
    if (stopped) return
    state.at = clock.now()
    // A copy, because the feed log of the server keeps the document.
    for (const room of entry.rooms) server.publish(room, { data: structuredClone(entry.tile) })
  }
  /** At most one message of a tile in each interval, and the last value at its end. */
  const publishLater = (entry: StoredTile) => {
    const state = sent.get(entry.tile.id)
    const wait = (state?.at ?? Number.NEGATIVE_INFINITY) + throttleMs - clock.now()
    if (!state || wait <= 0) return publish(entry)
    state.waiting = entry
    state.timer ??= clock.setTimeout(() => state.waiting && publish(state.waiting), wait)
  }

  const roomsOf = (init: TileInit): string[] | undefined => {
    if (init.rooms !== undefined) return [init.rooms].flat()
    return init.dashboard === undefined ? undefined : [tileRoom(init.dashboard)]
  }

  async function change(id: string, init: TileInit): Promise<TileResource> {
    const { value } = init
    if (typeof value === 'number' && !Number.isFinite(value))
      throw new Error('dovetail: the value of a tile is a finite number, a text or null')
    if (init.status != null && !TILE_STATUSES.includes(init.status))
      throw new Error(`dovetail: the status of a tile is one of ${TILE_STATUSES.join(', ')}`)
    const found = await store.load(id)
    const rooms = roomsOf(init) ?? found?.rooms
    if (!rooms?.length) throw new Error('dovetail: a new tile needs a dashboard or rooms')
    const before = found?.tile.attributes
    const label = init.label ?? before?.label
    if (!label) throw new Error('dovetail: a new tile needs a label')
    const series = [...(before?.series ?? [])]
    if (typeof value === 'number' && init.sample !== false) series.push(value)
    const tile: TileResource = {
      type: TILE_TYPE,
      id,
      attributes: {
        label,
        value: value === undefined ? (before?.value ?? null) : value,
        unit: init.unit === undefined ? (before?.unit ?? null) : init.unit,
        description:
          init.description === undefined ? (before?.description ?? null) : init.description,
        previous: init.previous === undefined ? (before?.previous ?? null) : init.previous,
        series: maxSeries === 0 ? [] : series.slice(-maxSeries),
        status: init.status === undefined ? (before?.status ?? null) : init.status,
        position: init.position ?? before?.position ?? 0,
        updatedAt: new Date(clock.now()).toISOString(),
      },
    }
    const entry = { tile, rooms }
    await store.save(entry)
    if (typeof value === 'number') gauge?.record(value, { 'dovetail.tile.id': id })
    publishLater(entry)
    return structuredClone(tile)
  }

  return {
    set: change,
    async increment(id, by = 1) {
      const found = await store.load(id)
      if (!found) return undefined
      const { value } = found.tile.attributes
      if (typeof value !== 'number')
        throw new Error(`dovetail: the value of the tile ${id} is not a number`)
      return change(id, { value: value + by })
    },
    async remove(id) {
      const found = await store.load(id)
      if (!found) return false
      await store.delete(id)
      const state = sent.get(id)
      if (state?.timer !== undefined) clock.clearTimeout(state.timer)
      sent.delete(id)
      for (const room of found.rooms) server.remove(room, { type: TILE_TYPE, id })
      return true
    },
    async get(id) {
      return (await store.load(id))?.tile
    },
    async list(room) {
      return [...(await store.list(room))].sort(inOrder)
    },
    flush() {
      for (const state of sent.values()) if (state.waiting) publish(state.waiting)
    },
    stop() {
      stopped = true
      for (const state of sent.values())
        if (state.timer !== undefined) clock.clearTimeout(state.timer)
      sent.clear()
      stopSnapshot()
    },
  }
}
