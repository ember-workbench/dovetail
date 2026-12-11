import { describe, expect, it } from 'vitest'
import { AUDIT_TYPE, auditCanonical, auditRoom, isAuditEvent } from '../src/audit'
import type { AuditResource } from '../src/audit'

const event: AuditResource = {
  type: 'audit-event',
  id: 'e1',
  attributes: {
    action: 'updated',
    at: '2026-12-11T12:00:00.000Z',
    changes: { title: ['Plan', 'Plan B'], done: [false, true] },
    summary: null,
    metadata: { ip: '10.0.0.1' },
    seq: 2,
    previousHash: 'abc',
    hash: 'def',
    traceparent: null,
  },
  relationships: {
    actor: { data: { type: 'user', id: 'u1' } },
    target: { data: { type: 'note', id: '1' } },
  },
}

describe('the audit contract', () => {
  it('has a type and a room for each record', () => {
    expect(AUDIT_TYPE).toBe('audit-event')
    expect(auditRoom({ type: 'note', id: '1' })).toBe('audit:note:1')
    expect(() => auditRoom({ type: 'note', id: '' })).toThrow(/needs a type and an id/)
  })

  it('knows an audit event', () => {
    expect(isAuditEvent(event)).toBe(true)
    expect(isAuditEvent({ ...event, type: 'note' })).toBe(false)
    expect(isAuditEvent({ type: 'audit-event', id: 'e', attributes: { action: 'x' } })).toBe(false)
    expect(isAuditEvent({ ...event, relationships: {} })).toBe(false)
  })

  it('gives the text of the hash: sorted keys, no white space, no hash and no trace', () => {
    expect(auditCanonical(event)).toBe(
      '{"action":"updated","actor":{"id":"u1","type":"user"},"at":"2026-12-11T12:00:00.000Z",' +
        '"changes":{"done":[false,true],"title":["Plan","Plan B"]},"id":"e1",' +
        '"metadata":{"ip":"10.0.0.1"},"previousHash":"abc","seq":2,"summary":null,' +
        '"target":{"id":"1","type":"note"}}',
    )
  })
})
