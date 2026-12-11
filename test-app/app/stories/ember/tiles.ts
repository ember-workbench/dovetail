// The data of the tile stories and render tests: plain `tile` resources, and a live in-page
// server with a tile board.
import { Connection } from '@dovetail-ts/core'
import { LiveTiles } from '@dovetail-ts/ember'
import { tileRoom } from '@dovetail-ts/protocol'
import type { TileAttributes, TileResource } from '@dovetail-ts/protocol'
import { inPageServer, tiles } from '@dovetail-ts/server/browser'

/** A `tile` resource. The default is a count of orders with no value before. */
export function tile(id: string, attributes: Partial<TileAttributes> = {}): TileResource {
  return {
    type: 'tile',
    id,
    attributes: {
      label: 'Orders today',
      value: 1204,
      unit: null,
      description: null,
      previous: null,
      series: [],
      status: null,
      position: 0,
      updatedAt: '2026-12-11T09:00:00.000Z',
      ...attributes,
    },
  }
}

export const orders = tile('orders', {
  previous: 1100,
  series: [980, 1010, 1040, 1100, 1090, 1150, 1204],
  description: 'Since midnight',
  status: 'ok',
  position: 1,
})
export const revenue = tile('revenue', {
  label: 'Revenue',
  value: 48210.5,
  unit: 'USD',
  previous: 51000,
  series: [52000, 51500, 51000, 49800, 48210.5],
  position: 2,
})
export const latency = tile('latency', {
  label: 'Checkout latency',
  value: 840,
  unit: 'ms',
  previous: 420,
  series: [410, 420, 415, 600, 840],
  status: 'warn',
  description: 'The slowest 5% of requests',
  position: 3,
})
export const errors = tile('errors', {
  label: 'Failed payments',
  value: 37,
  previous: 0,
  series: [0, 0, 2, 11, 37],
  status: 'critical',
  position: 4,
})
export const door = tile('door', { label: 'Warehouse door', value: 'Open', position: 5 })
export const waiting = tile('waiting', {
  label: 'Refunds',
  value: null,
  description: 'No value yet',
  position: 6,
})
export const steady = tile('steady', {
  label: 'Open tickets',
  value: 12,
  previous: 12,
  position: 7,
})

/** The dashboard of the live demo. */
export const DASHBOARD = 'sales'

/**
 * An in-page server with a tile board, and the live tiles of one dashboard on a client
 * connection. A story calls `order`, `slow` and `recover`, so it needs no timer.
 */
export class TilesDemo {
  readonly page = inPageServer()
  readonly board = tiles(this.page.server, { throttleMs: 0 })
  readonly connection = new Connection({ transport: () => this.page.connect() })
  readonly live = new LiveTiles(this.connection, tileRoom(DASHBOARD))
  #latency = 420

  constructor() {
    // The state of a connection is tracked, so it connects after the render that made it.
    void Promise.resolve().then(() => this.connection.connect())
    void this.board.set('orders', {
      dashboard: DASHBOARD,
      label: 'Orders today',
      value: 1204,
      previous: 1100,
      position: 1,
    })
    void this.board.set('latency', {
      dashboard: DASHBOARD,
      label: 'Checkout latency',
      value: this.#latency,
      unit: 'ms',
      status: 'ok',
      position: 2,
    })
  }

  /** One more order. */
  order = (): void => {
    void this.board.increment('orders')
  }

  /** The checkout becomes slow: the latency doubles, and the status follows it. */
  slow = (): void => this.#measure(this.#latency * 2)

  /** The checkout is fast again. */
  recover = (): void => this.#measure(420)

  stop(): void {
    this.live.destroy()
    this.board.stop()
    this.connection.close()
  }

  #measure(value: number): void {
    this.#latency = value
    const status = value >= 1600 ? 'critical' : value >= 800 ? 'warn' : 'ok'
    void this.board.set('latency', { value, status })
  }
}
