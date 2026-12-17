// The live data of the inspector panel. It follows the core objects and copies their state into
// tracked fields. The panel takes this model or a plain `InspectorSnapshot` (for stories).
import { tracked } from '@glimmer/tracking'
import type { Connection, PresencePeer, PresenceState, SyncState } from '@dovetail-ts/core'
import { readConnection, transitionLog } from '@dovetail-ts/integrations/switchyard'
import type { ConnectionSnapshot, ConnectionTransition } from '@dovetail-ts/integrations/switchyard'

/** A room of the connection, with its last feed cursor and its number of holders. */
export interface InspectorRoom {
  room: string
  cursor: string | undefined
  holders: number
}

/** The peers of one presence room. */
export interface InspectorPresence {
  room: string
  peers: readonly PresencePeer[]
}

/** The sync state of one document. */
export interface InspectorDoc {
  room: string
  doc: string
  synced: boolean
}

/** What the panel shows. */
export interface InspectorSnapshot {
  readonly connection: ConnectionSnapshot | undefined
  readonly history: readonly ConnectionTransition[]
  readonly rooms: readonly InspectorRoom[]
  readonly sync: SyncState | undefined
  readonly presence: readonly InspectorPresence[]
  readonly docs: readonly InspectorDoc[]
}

/** The part of a `SyncClient` that the inspector reads. */
export interface SyncLike {
  readonly state: SyncState
  onChange(listener: (state: SyncState) => void): () => void
}

/** A presence room and its room name. A `LivePresence` of `@dovetail-ts/ember` fits. */
export interface PresenceLike {
  readonly room: string
  readonly presence: {
    readonly state: PresenceState
    subscribe(listener: (state: PresenceState) => void): () => void
  }
}

/** The part of a `DocSession` that the inspector reads. */
export interface DocLike {
  readonly room: string
  readonly doc: string
  readonly synced: boolean
  onSyncChange(listener: (synced: boolean) => void): () => void
}

export interface InspectorSources {
  /** The `dovetail` service of `@dovetail-ts/ember`: its connection and its sync client. */
  dovetail?: { readonly connection?: Connection | undefined; readonly sync?: SyncLike | undefined }
  connection?: Connection | undefined
  sync?: SyncLike | undefined
  presence?: readonly PresenceLike[] | undefined
  docs?: readonly DocLike[] | undefined
  /** The number of transitions to keep. Default 100. */
  limit?: number
  /** The clock of the history. Default `Date.now`. */
  now?: () => number
}

/** Follows the core objects of `sources` until `destroy()`. */
export class InspectorModel implements InspectorSnapshot {
  @tracked connection: ConnectionSnapshot | undefined
  @tracked history: readonly ConnectionTransition[] = []
  @tracked rooms: readonly InspectorRoom[] = []
  @tracked sync: SyncState | undefined
  @tracked presence: readonly InspectorPresence[] = []
  @tracked docs: readonly InspectorDoc[] = []
  readonly #stops: (() => void)[] = []

  constructor(sources: InspectorSources) {
    const connection = sources.connection ?? sources.dovetail?.connection
    const sync = sources.sync ?? sources.dovetail?.sync
    if (connection) this.#follow(connection, sources)
    if (sync) this.#followSync(sync)
    this.#followPresence(sources.presence ?? [])
    this.#followDocs(sources.docs ?? [])
  }

  #followSync(sync: SyncLike): void {
    this.sync = sync.state
    this.#stops.push(sync.onChange(state => (this.sync = state)))
  }

  #followPresence(presence: readonly PresenceLike[]): void {
    const read = () => {
      this.presence = presence.map(({ room, presence: p }) => ({ room, peers: p.state.peers }))
    }
    read()
    for (const { presence: p } of presence) this.#stops.push(p.subscribe(read))
  }

  #followDocs(docs: readonly DocLike[]): void {
    const read = () => {
      this.docs = docs.map(({ room, doc, synced }) => ({ room, doc, synced }))
    }
    read()
    for (const doc of docs) this.#stops.push(doc.onSyncChange(read))
  }

  #follow(connection: Connection, sources: InspectorSources): void {
    // The cursor of a join comes after the `ack` listeners, so the model reads again on the join.
    const followed = new Set<string>()
    const read = () => {
      for (const room of connection.rooms) {
        if (followed.has(room)) continue
        followed.add(room)
        this.#stops.push(connection.onJoin(room, read))
      }
      this.connection = readConnection(connection)
      this.rooms = connection.rooms.map(room => ({
        room,
        cursor: connection.cursor(room),
        holders: connection.holders(room),
      }))
    }
    read()
    const log = transitionLog(connection, {
      ...(sources.limit ? { limit: sources.limit } : {}),
      ...(sources.now ? { now: sources.now } : {}),
    })
    this.#stops.push(
      log.subscribe(() => (this.history = log.entries)),
      log.stop,
      connection.onStateChange(read),
      // The rooms change with a join or a leave (an ack), and the cursors with a feed.
      connection.onMessage('ack', read),
      connection.onMessage('feed', read),
      // A component can take a hold in a render that already read the model, so read later.
      connection.onHoldersChange(() => queueMicrotask(read)),
    )
  }

  /** Stops following the core objects. The last state stays. */
  destroy(): void {
    for (const stop of this.#stops.splice(0)) stop()
  }
}
