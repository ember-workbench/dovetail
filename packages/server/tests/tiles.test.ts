import { describe, expect, it } from 'vitest'
import type { JsonApiDocument, ResourceIdentifier, TileResource } from '@dovetail-ts/protocol'
import { FakeClock } from '../../test-support/src/index.ts'
import { MemoryTileStore, tiles } from '../src/index.ts'
import type { OtelMetricsApi, SnapshotProvider, TilesOptions } from '../src/index.ts'

const START = Date.parse('2026-12-11T09:00:00.000Z')

/** A server that keeps each publish and each remove. */
function setup(options: TilesOptions = {}) {
  const clock = new FakeClock(START)
  const feed: { room: string; tile: TileResource }[] = []
  const removed: { room: string; ref: ResourceIdentifier }[] = []
  const providers: SnapshotProvider[] = []
  const server = {
    publish(room: string, document: JsonApiDocument) {
      feed.push({ room, tile: structuredClone(document.data as TileResource) })
      return 'c1'
    },
    remove(room: string, ref: ResourceIdentifier) {
      removed.push({ room, ref })
      return 'c1'
    },
    snapshot(provider: SnapshotProvider) {
      providers.push(provider)
      return () => void providers.splice(providers.indexOf(provider), 1)
    },
  }
  const board = tiles(server, { clock, throttleMs: 0, ...options })
  const snapshot = async (room: string) =>
    (await Promise.all(providers.map(p => p(room, null))))
      .flatMap(d => d ?? [])
      .map(d => d.data as TileResource)
  const values = () => feed.map(entry => entry.tile.attributes.value)
  return { clock, feed, removed, board, snapshot, values, providers }
}

describe('tiles', () => {
  it('publishes a new tile to the room of its dashboard', async () => {
    const { board, feed } = setup()
    const tile = await board.set('orders', {
      dashboard: 'sales',
      label: 'Orders today',
      value: 120,
    })
    expect(tile).toEqual({
      type: 'tile',
      id: 'orders',
      attributes: {
        label: 'Orders today',
        value: 120,
        unit: null,
        description: null,
        previous: null,
        series: [120],
        status: null,
        position: 0,
        updatedAt: '2026-12-11T09:00:00.000Z',
      },
    })
    expect(feed).toEqual([{ room: 'dashboard:sales', tile }])
  })

  it('needs a label and a room for a new tile', async () => {
    const { board } = setup()
    await expect(board.set('orders', { dashboard: 'sales', value: 1 })).rejects.toThrow(/label/)
    await expect(board.set('orders', { label: 'Orders', value: 1 })).rejects.toThrow(/dashboard/)
    await expect(
      board.set('orders', { dashboard: 'sales', label: 'Orders', value: Number.NaN }),
    ).rejects.toThrow(/value/)
  })

  it('changes only what a later set gives, and adds each number to the series', async () => {
    const { board, clock, feed } = setup({ maxSeries: 3 })
    await board.set('latency', {
      rooms: ['dashboard:ops', 'team:1'],
      label: 'Latency',
      value: 40,
      unit: 'ms',
      position: 2,
    })
    clock.tick(1_000)
    for (const value of [50, 60, 70]) await board.set('latency', { value })
    const tile = await board.set('latency', { status: 'warn', previous: 45, description: 'p95' })
    expect(tile.attributes).toEqual({
      label: 'Latency',
      value: 70,
      unit: 'ms',
      description: 'p95',
      previous: 45,
      // The newest 3 values. A set with no value adds no point.
      series: [50, 60, 70],
      status: 'warn',
      position: 2,
      updatedAt: '2026-12-11T09:00:01.000Z',
    })
    expect(feed.at(-1)?.room).toBe('team:1')
    expect(feed.filter(entry => entry.room === 'dashboard:ops')).toHaveLength(5)
    expect((await board.set('latency', { status: null })).attributes.status).toBeNull()
  })

  it('keeps a text value out of the series', async () => {
    const { board } = setup()
    const tile = await board.set('door', { dashboard: 'ops', label: 'Door', value: 'Open' })
    expect(tile.attributes).toMatchObject({ value: 'Open', series: [] })
    const kept = await board.set('door', { value: 3, sample: false })
    expect(kept.attributes.series).toEqual([])
  })

  it('adds to the number of a tile', async () => {
    const { board, values } = setup()
    await board.set('orders', { dashboard: 'sales', label: 'Orders', value: 10 })
    expect((await board.increment('orders'))?.attributes.value).toBe(11)
    expect((await board.increment('orders', -5))?.attributes.value).toBe(6)
    expect(values()).toEqual([10, 11, 6])
    await expect(board.increment('none')).resolves.toBeUndefined()
    await board.set('door', { dashboard: 'ops', label: 'Door', value: 'Open' })
    await expect(board.increment('door')).rejects.toThrow(/number/)
  })

  it('sends one message for many changes in a short time, with the last value', async () => {
    const { board, clock, values } = setup({ throttleMs: 1_000 })
    await board.set('orders', { dashboard: 'sales', label: 'Orders', value: 1 })
    await board.set('orders', { value: 2 })
    await board.set('orders', { value: 3 })
    expect(values()).toEqual([1])
    // A member that joins now gets the newest value.
    expect((await board.get('orders'))?.attributes.value).toBe(3)
    clock.tick(1_000)
    expect(values()).toEqual([1, 3])
    clock.tick(5_000)
    await board.set('orders', { value: 4 })
    expect(values()).toEqual([1, 3, 4])
  })

  it('sends the changes that wait on flush, and none after stop', async () => {
    const { board, clock, values, providers } = setup({ throttleMs: 1_000 })
    await board.set('orders', { dashboard: 'sales', label: 'Orders', value: 1 })
    await board.set('orders', { value: 2 })
    board.flush()
    expect(values()).toEqual([1, 2])
    await board.set('orders', { value: 3 })
    board.stop()
    clock.tick(5_000)
    expect(values()).toEqual([1, 2])
    expect(providers).toEqual([])
  })

  it('gives the tiles of a room to a member that joins later, in order', async () => {
    const { board, snapshot } = setup()
    await board.set('b', { dashboard: 'sales', label: 'B', value: 1, position: 2 })
    await board.set('a', { dashboard: 'sales', label: 'A', value: 1, position: 1 })
    await board.set('c', { dashboard: 'ops', label: 'C', value: 1 })
    expect((await snapshot('dashboard:sales')).map(tile => tile.id)).toEqual(['a', 'b'])
    expect((await board.list('dashboard:ops')).map(tile => tile.id)).toEqual(['c'])
  })

  it('removes a tile from its rooms', async () => {
    const { board, removed, snapshot } = setup()
    await board.set('orders', { rooms: ['dashboard:sales', 'team:1'], label: 'Orders', value: 1 })
    await expect(board.remove('orders')).resolves.toBe(true)
    expect(removed).toEqual([
      { room: 'dashboard:sales', ref: { type: 'tile', id: 'orders' } },
      { room: 'team:1', ref: { type: 'tile', id: 'orders' } },
    ])
    expect(await snapshot('dashboard:sales')).toEqual([])
    await expect(board.remove('orders')).resolves.toBe(false)
  })

  it('shares the tiles of a store between two boards', async () => {
    const store = new MemoryTileStore()
    const first = setup({ store })
    const second = setup({ store })
    await first.board.set('orders', { dashboard: 'sales', label: 'Orders', value: 5 })
    const tile = await second.board.increment('orders', 2)
    expect(tile?.attributes).toMatchObject({ label: 'Orders', value: 7, series: [5, 7] })
    expect(second.feed.at(-1)?.room).toBe('dashboard:sales')
  })

  it('records each number as an OpenTelemetry gauge', async () => {
    const record: unknown[] = []
    const otel: OtelMetricsApi = {
      metrics: {
        getMeter: name => ({
          createGauge: (gauge, options) => {
            record.push(['gauge', name, gauge, options])
            return {
              record: (value, attributes) => void record.push(['record', value, attributes]),
            }
          },
        }),
      },
    }
    const { board } = setup({ otel })
    await board.set('orders', { dashboard: 'sales', label: 'Orders today', value: 120 })
    await board.set('orders', { value: 121 })
    await board.set('door', { dashboard: 'ops', label: 'Door', value: 'Open' })
    expect(record).toEqual([
      [
        'gauge',
        'dovetail',
        'dovetail.tile.value',
        { description: 'The value of a dashboard tile' },
      ],
      ['record', 120, { 'dovetail.tile.id': 'orders' }],
      ['record', 121, { 'dovetail.tile.id': 'orders' }],
    ])
  })
})
