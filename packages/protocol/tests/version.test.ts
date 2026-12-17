import { describe, expect, it } from 'vitest'
import { PROTOCOL_VERSION, SUPPORTED_VERSIONS, negotiateVersion } from '../src/index.ts'

describe('negotiateVersion', () => {
  it('picks the highest version that both sides support', () => {
    expect(negotiateVersion([1, 2, 3], [1, 2])).toBe(2)
    expect(negotiateVersion([3, 1], [1, 3])).toBe(3)
  })

  it('gives null when the sides have no common version', () => {
    expect(negotiateVersion([2], [1])).toBeNull()
    expect(negotiateVersion([], [1])).toBeNull()
  })

  it('keeps version 1 as the base version, and supports version 2 (ADR 0033)', () => {
    expect(PROTOCOL_VERSION).toBe(1)
    expect(SUPPORTED_VERSIONS).toEqual([1, 2])
  })
})
