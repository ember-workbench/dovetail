import { describe, expect, it } from 'vitest'
import { LOCK_ACTIONS, LOCK_TYPE, isLock, lockId, lockRoom } from '../src/index.ts'

const lock = {
  type: 'record-lock',
  id: 'note:1',
  attributes: {
    acquiredAt: '2026-12-11T09:00:00.000Z',
    expiresAt: '2026-12-11T09:00:30.000Z',
    ttl: 30_000,
    holderName: 'Ana',
    traceparent: null,
  },
  relationships: {
    holder: { data: { type: 'user', id: 'u1' } },
    target: { data: { type: 'note', id: '1' } },
  },
}

describe('the record-lock resource', () => {
  it('has a type, three actions, an id and a room for each record', () => {
    expect(LOCK_TYPE).toBe('record-lock')
    expect(LOCK_ACTIONS).toEqual(['acquire', 'release', 'take-over'])
    expect(lockId({ type: 'note', id: '1' })).toBe('note:1')
    expect(lockRoom({ type: 'note', id: '1' })).toBe('lock:note:1')
    expect(() => lockRoom({ type: 'note', id: '' })).toThrow(/type and an id/)
  })

  it('knows a lock from another resource', () => {
    expect(isLock(lock)).toBe(true)
    expect(isLock({ ...lock, type: 'note' })).toBe(false)
    expect(isLock({ type: 'record-lock', id: 'note:1' })).toBe(false)
    expect(isLock({ ...lock, relationships: { holder: { data: null } } })).toBe(false)
  })
})
