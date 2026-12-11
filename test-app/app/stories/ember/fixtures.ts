// The data of the Dovetail stories: plain presence states, dead letters, and a live in-page
// server for the editor stories.
import { Connection, DocSession } from '@dovetail-ts/core'
import type { DeadLetter, PresencePeer, PresenceStatus, PresenceUser } from '@dovetail-ts/core'
import { MemoryDocStorage } from '@dovetail-ts/crdt'
import type { JsonObject } from '@dovetail-ts/crdt'
import { yjsEngine } from '@dovetail-ts/crdt-yjs'
import { LiveDoc } from '@dovetail-ts/ember'
import type { PresenceSource } from '@dovetail-ts/ember'
import { inPageServer } from '@dovetail-ts/server/browser'

// Dark colors, so the white names on the pointers and the carets have enough contrast.
const COLORS = ['#1d4ed8', '#b91c1c', '#047857', '#7c3aed', '#9a3412', '#0e7490', '#be185d']
const NAMES = ['Ana Lima', 'Ben Okafor', 'Cy Park', 'Di Moreau', 'Ed Silva', 'Flo Berg']

export const ana: PresenceUser = { id: 'u0', name: 'Ana Lima', color: '#1d4ed8' }
export const ben: PresenceUser = { id: 'u1', name: 'Ben Okafor', color: '#b91c1c' }

export interface PeerSpec {
  status?: PresenceStatus
  typing?: boolean
  pointer?: { x: number; y: number }
  /** The form field that has the focus of the peer. */
  field?: string
}

const extraOf = (spec: PeerSpec): JsonObject => (spec.field ? { field: spec.field } : {})

/** A presence with Ana as the local user, and a peer for each spec. */
export function room(...specs: PeerSpec[]): PresenceSource {
  const peers: PresencePeer[] = specs.map((spec, i) => ({
    clientId: `client-${i}`,
    user: {
      id: `u${i + 1}`,
      name: NAMES[(i + 1) % NAMES.length] ?? 'Guest',
      color: COLORS[(i + 1) % COLORS.length] ?? '#000000',
    },
    status: spec.status ?? 'online',
    typing: spec.typing ?? false,
    pointer: spec.pointer ?? null,
    extra: extraOf(spec),
  }))
  return {
    state: {
      self: { user: ana, status: 'online', typing: false, pointer: null, extra: {} },
      peers,
    },
  }
}

/** `count` peers, each one online. */
export const crowd = (count: number): PresenceSource =>
  room(...Array.from({ length: count }, () => ({})))

/** Two writes that the server refused. */
export const deadLetters: DeadLetter[] = [
  {
    id: 'w1',
    seq: 1,
    room: 'note:1',
    attempts: 1,
    op: { op: 'upsert', document: { data: { type: 'note', id: '1', attributes: { title: '' } } } },
    dependsOn: [],
    status: 422,
    errors: [{ title: 'Invalid', detail: 'The title is empty' }],
  },
  {
    id: 'w2',
    seq: 2,
    room: 'note:2',
    attempts: 1,
    op: { op: 'delete', ref: { type: 'note', id: '2' } },
    dependsOn: [],
    status: 403,
    errors: [],
  },
]

/** An in-page server, and documents of one room on their own connections. */
export class LiveRoom {
  readonly page = inPageServer()
  readonly server = this.page.server
  #connections: Connection[] = []
  #docs: LiveDoc[] = []

  /** A new client transport on the in-page server. */
  transport = () => this.page.connect()

  /** A Yjs document of `room`, synced on a new connection. */
  doc(room: string): LiveDoc {
    const connection = new Connection({ transport: this.transport })
    // The state of a connection is tracked, so it connects after the render that made it.
    void Promise.resolve().then(() => connection.connect())
    this.#connections.push(connection)
    const handle = yjsEngine().create()
    const doc = new LiveDoc(room, handle, () =>
      Promise.resolve(
        new DocSession({ connection, room, doc: 'body', handle, storage: new MemoryDocStorage() }),
      ),
    )
    this.#docs.push(doc)
    return doc
  }

  destroy(): void {
    for (const doc of this.#docs) void doc.destroy()
    for (const connection of this.#connections) connection.close()
    this.server.close()
  }
}
