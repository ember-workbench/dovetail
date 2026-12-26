import { describe, expect, it } from 'vitest'
import { TILE_TYPE, isTile, tileDelta, tileRoom } from '../src/index.ts'
import type { TileAttributes, TileResource } from '../src/index.ts'

const tile = (attributes: Partial<TileAttributes> = {}): TileResource => ({
  type: 'tile',
  id: 'orders',
  attributes: {
    label: 'Orders today',
    value: 120,
    unit: null,
    description: null,
    previous: null,
    series: [],
    status: null,
    position: 0,
    updatedAt: '2026-12-11T09:00:00.000Z',
    ...attributes,
  },
})

describe('the tile resource', () => {
  it('has a type and a room for each dashboard', () => {
    expect(TILE_TYPE).toBe('tile')
    expect(tileRoom('sales')).toBe('dashboard:sales')
    expect(() => tileRoom('')).toThrow(/dashboard name/)
  })

  it('knows a tile with a label and a value', () => {
    expect(isTile(tile())).toBe(true)
    expect(isTile(tile({ value: 'Open' }))).toBe(true)
    expect(isTile(tile({ value: null }))).toBe(true)
    expect(isTile({ type: 'note', id: 'n1' })).toBe(false)
    expect(isTile({ type: 'tile', id: 't1', attributes: { value: 1 } })).toBe(false)
    expect(isTile({ type: 'tile', id: 't1', attributes: { label: 'x', value: true } })).toBe(false)
    expect(
      isTile({ type: 'tile', id: 't1', attributes: { label: 'x', value: 1, status: 'red' } }),
    ).toBe(false)
  })

  it('gives the change from the value before', () => {
    expect(tileDelta(tile({ previous: 100 }))).toEqual({ change: 20, percent: 20, direction: 'up' })
    expect(tileDelta(tile({ value: 90, previous: 120 }))).toEqual({
      change: -30,
      percent: -25,
      direction: 'down',
    })
    expect(tileDelta(tile({ previous: 120 }))).toEqual({ change: 0, percent: 0, direction: 'flat' })
    // No percent from zero.
    expect(tileDelta(tile({ previous: 0 }))).toEqual({
      change: 120,
      percent: null,
      direction: 'up',
    })
  })

  it('gives no change with no number to compare', () => {
    expect(tileDelta(tile())).toBeNull()
    expect(tileDelta(tile({ value: 'Open', previous: 3 }))).toBeNull()
    expect(tileDelta(tile({ value: null, previous: 3 }))).toBeNull()
  })
})
