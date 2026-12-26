// The data of the audit trail stories and render tests: plain `audit-event` resources, and a
// live in-page server with an audit trail.
import { Connection } from '@dovetail-ts/core'
import { LiveAudit } from '@dovetail-ts/ember'
import type { AuditAttributes, AuditResource, ResourceIdentifier } from '@dovetail-ts/protocol'
import { auditTrail, inPageServer } from '@dovetail-ts/server/browser'

const minute = (m: number) => new Date(Date.UTC(2026, 11, 11, 9, m)).toISOString()

export const NOTE: ResourceIdentifier = { type: 'note', id: '1' }
const NAMES: Record<string, string> = { u1: 'Ana Lima', u2: 'Ben Okafor' }

/** The name of a demo user. */
export const actorName = (actor: ResourceIdentifier) => NAMES[actor.id] ?? actor.id
/** A time that is the same in each time zone, so a test can read it. */
export const utcTime = (iso: string) => iso.slice(0, 16).replace('T', ' ')

/** An `audit-event` resource of the note. The hash is not a real one. */
export function event(
  seq: number,
  action: string,
  attributes: Partial<AuditAttributes> = {},
  actor: string | null = 'u1',
): AuditResource {
  return {
    type: 'audit-event',
    id: `e${seq}`,
    attributes: {
      action,
      at: minute(seq),
      changes: null,
      summary: null,
      metadata: {},
      seq,
      previousHash: seq > 1 ? `hash-${seq - 1}` : null,
      hash: `hash-${seq}`,
      traceparent: null,
      ...attributes,
    },
    relationships: {
      actor: { data: actor ? { type: 'user', id: actor } : null },
      target: { data: NOTE },
    },
  }
}

/** Four events of one note, the newest first. */
export const EVENTS: AuditResource[] = [
  event(4, 'archived', {}, null),
  event(3, 'updated', { changes: { apiToken: ['[redacted]', '[redacted]'] } }, 'u2'),
  event(2, 'updated', {
    changes: { title: ['Plan', 'Plan B'], done: [false, true], dueOn: [null, '2026-12-24'] },
    summary: 'After the review',
  }),
  event(1, 'created', { changes: { title: [null, 'Plan'] } }),
]

/**
 * An in-page server with an audit trail, and the live events of the audit room of one note on a
 * client connection.
 */
export class AuditDemo {
  readonly page = inPageServer()
  readonly trail = auditTrail(this.page.server)
  readonly connection = new Connection({ transport: () => this.page.connect() })
  readonly live = new LiveAudit(this.connection, 'audit:note:1')
  #title = 'Plan'
  #edits = 0

  constructor() {
    // The state of a connection is tracked, so it connects after the render that made it.
    void Promise.resolve().then(() => this.connection.connect())
  }

  /** Ana changes the title of the note. */
  edit = async (): Promise<void> => {
    const next = `Plan ${String.fromCharCode(66 + (this.#edits++ % 25))}`
    await this.trail.record({
      action: 'updated',
      actor: { type: 'user', id: 'u1' },
      target: NOTE,
      changes: { title: [this.#title, next] },
    })
    this.#title = next
  }

  /** The system archives the note. */
  archive = async (): Promise<void> => {
    await this.trail.record({ action: 'archived', target: NOTE })
  }

  stop(): void {
    this.live.destroy()
    this.trail.stop()
    this.connection.close()
  }
}
