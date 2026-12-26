import { describe, expect, it } from 'vitest'
import type { Connection } from '@dovetail-ts/core'
import type { FeedMessage, StoreOp, TileAttributes, TileResource } from '@dovetail-ts/protocol'
import { LiveTiles, formatTileValue, sparkline } from '../src/tiles.ts'

/** The part of a connection that `LiveTiles` uses. A test sends the feeds and the resets. */
class Feeds {
  feeds = new Map<string, Set<(message: FeedMessage) => void>>()
  resets = new Map<string, Set<() => void>>()
  held: string[] = []

  onFeed(room: string, listener: (message: FeedMessage) => void): () => void {
    const set = this.feeds.get(room) ?? new Set()
    this.feeds.set(room, set.add(listener))
    return () => set.delete(listener)
  }

  onReset(room: string, listener: () => void): () => void {
    const set = this.resets.get(room) ?? new Set()
    this.resets.set(room, set.add(listener))
    return () => set.delete(listener)
  }

  retain(room: string): () => void {
    this.held.push(room)
    return () => void this.held.splice(this.held.indexOf(room), 1)
  }

  send(room: string, ...ops: StoreOp[]): void {
    for (const listener of this.feeds.get(room) ?? [])
      listener({ type: 'feed', room, cursor: 'c1', ops })
  }

  reset(room: string): void {
    for (const listener of this.resets.get(room) ?? []) listener()
  }
}

function resource(id: string, attributes: Partial<TileAttributes> = {}) {
  return {
    type: 'tile',
    id,
    attributes: {
      label: id,
      value: 1,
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

const upsert = (id: string, attributes: Partial<TileAttributes> = {}): StoreOp => ({
  op: 'upsert',
  document: { data: resource(id, attributes) },
})

const remove = (id: string, type = 'tile'): StoreOp => ({ op: 'delete', ref: { type, id } })

function world(rooms: string | string[]) {
  const feeds = new Feeds()
  const live = new LiveTiles(feeds as unknown as Connection, rooms)
  return { feeds, live }
}

const ids = (tiles: readonly TileResource[]) => tiles.map(tile => tile.id)

describe('LiveTiles', () => {
  it('holds its rooms, and has their tiles in the order of the dashboard', () => {
    const { feeds, live } = world(['dashboard:sales', 'dashboard:ops'])
    expect(feeds.held).toEqual(['dashboard:sales', 'dashboard:ops'])
    expect(live.tiles).toEqual([])
    feeds.send('dashboard:sales', upsert('b', { position: 2 }), upsert('c', { position: 2 }))
    feeds.send('dashboard:ops', upsert('a', { position: 1 }))
    feeds.send('other', upsert('x'))
    expect(ids(live.tiles)).toEqual(['a', 'b', 'c'])
    expect(live.get('a')?.attributes.label).toBe('a')
    expect(live.get('none')).toBeUndefined()
  })

  it('takes one room as a string, and has each change of a tile', () => {
    const { feeds, live } = world('dashboard:sales')
    feeds.send('dashboard:sales', {
      op: 'upsert',
      document: { data: [resource('a'), resource('b')] },
    })
    feeds.send('dashboard:sales', upsert('a', { value: 7 }))
    expect(ids(live.tiles)).toEqual(['a', 'b'])
    expect(live.get('a')?.attributes.value).toBe(7)
  })

  it('removes a tile when no room of it has the tile', () => {
    const { feeds, live } = world(['dashboard:sales', 'team'])
    feeds.send('dashboard:sales', upsert('a'))
    feeds.send('team', upsert('a'))
    feeds.send('dashboard:sales', remove('a'))
    expect(ids(live.tiles)).toEqual(['a'])
    feeds.send('team', remove('a'))
    expect(live.tiles).toEqual([])
  })

  it('ignores other records, and a tile with a status that it does not know', () => {
    const { feeds, live } = world('dashboard:sales')
    feeds.send(
      'dashboard:sales',
      upsert('a'),
      { op: 'upsert', document: { data: { type: 'note', id: '1', attributes: {} } } },
      { op: 'upsert', document: { data: null } },
      upsert('x', { status: 'purple' as never }),
      remove('a', 'note'),
    )
    expect(ids(live.tiles)).toEqual(['a'])
  })

  it('drops the tiles of a room on a reset join, because the server sends them again', () => {
    const { feeds, live } = world(['dashboard:sales', 'team'])
    feeds.send('dashboard:sales', upsert('a'), upsert('both'))
    feeds.send('team', upsert('both'), upsert('b'))
    feeds.reset('dashboard:sales')
    expect(ids(live.tiles)).toEqual(['b', 'both'])
  })

  it('leaves its rooms and stops on destroy', () => {
    const { feeds, live } = world('dashboard:sales')
    feeds.send('dashboard:sales', upsert('a'))
    live.destroy()
    feeds.send('dashboard:sales', upsert('b'))
    expect(feeds.held).toEqual([])
    expect(ids(live.tiles)).toEqual(['a'])
  })
})

describe('sparkline', () => {
  it('gives the points of a line for a series, with the largest value at the top', () => {
    expect(sparkline([0, 5, 10], 100, 20)).toBe('0,20 50,10 100,0')
    expect(sparkline([3, 1], 10, 10)).toBe('0,0 10,10')
  })

  it('gives a level line for a series with one value', () => {
    expect(sparkline([4, 4, 4], 100, 20)).toBe('0,10 50,10 100,10')
  })

  it('gives no line for less than two points, and ignores values that are not finite', () => {
    expect(sparkline([], 100, 20)).toBe('')
    expect(sparkline([1], 100, 20)).toBe('')
    expect(sparkline([1, Number.NaN, 3], 100, 20)).toBe('0,20 100,0')
  })
})

describe('formatTileValue', () => {
  it('groups the digits of a number, with two decimal places at most', () => {
    expect(formatTileValue(1234567.891, 'en-US')).toBe('1,234,567.89')
    expect(formatTileValue(12, 'en-US')).toBe('12')
    expect(formatTileValue(1234.5, 'de-DE')).toBe('1.234,5')
  })

  it('keeps a text, and gives a dash for no value', () => {
    expect(formatTileValue('Open', 'en-US')).toBe('Open')
    expect(formatTileValue(null, 'en-US')).toBe('–')
  })
})
