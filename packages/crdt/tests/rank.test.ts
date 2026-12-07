import { describe, expect, it } from 'vitest'
import { rankBetween } from '../src/index.ts'

describe('rankBetween', () => {
  it('gives a first rank, and ranks before and after it', () => {
    const first = rankBetween()
    expect(first).toBe('V')
    expect(rankBetween(first) > first).toBe(true)
    expect(rankBetween(undefined, first) < first).toBe(true)
  })

  it('gives a rank between two neighbours', () => {
    expect(rankBetween('a', 'b')).toBe('aV')
    const rank = rankBetween('a', 'aV')
    expect(rank > 'a' && rank < 'aV').toBe(true)
  })

  it('does not run out: 10,000 moves to the place just after the first (FR-2)', () => {
    const first = rankBetween()
    let after = rankBetween(first)
    const seen = new Set<string>()
    for (let i = 0; i < 10_000; i++) {
      const rank = rankBetween(first, after)
      expect(rank > first && rank < after).toBe(true)
      expect(seen.has(rank)).toBe(false)
      seen.add(rank)
      after = rank
    }
  })

  it('refuses ranks that are not in order or not valid', () => {
    expect(() => rankBetween('b', 'a')).toThrow(RangeError)
    expect(() => rankBetween('a', 'a')).toThrow(RangeError)
    expect(() => rankBetween('a0')).toThrow(RangeError)
    expect(() => rankBetween('a-')).toThrow(RangeError)
  })
})
