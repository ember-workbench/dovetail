// The Lattice binding (ADR 0010, ADR 0019, ADR 0031): live rows, rows on a shared map, presence
// on cells, and a transport bridge for the Lattice collab layer. `@ember-lattice/*` is not on npm
// yet, so the binding types against local interfaces that the Lattice classes fit structurally.
import type { Connection, PresencePeer } from '@dovetail-ts/core'
import type {
  JsonApiDocument,
  JsonObject,
  JsonValue,
  Resource,
  StoreOp,
} from '@dovetail-ts/protocol'

import { resourcesOf } from './resources'

export { boardMove, mapSource } from './lattice-map'
export type {
  BoardMoveOptions,
  MapDataSource,
  MapSourceOptions,
  MutateResultLike,
  RowOpLike,
  SharedMapLike,
} from './lattice-map'

// Live rows.

/**
 * The request of `DataSource.getRows` of `@ember-lattice/data`. `mapSource` reads only an offset
 * range. The other bindings do not read it.
 */
export interface RowsRequestLike {
  range?: { start?: number; end?: number } | object
}

/** A live update of `DataSource.subscribe` of `@ember-lattice/data`. */
export interface LatticeTransaction<Row> {
  v: 1
  add?: Row[]
  update?: Row[]
  /** Row ids. */
  remove?: string[]
}

/** The parts of a Lattice `DataSource` that the binding uses, as `warpDriveDataSource` makes it. */
export interface LatticeDataSource<Row> {
  readonly capabilities: { readonly push: boolean }
  getRows(request: RowsRequestLike, signal: AbortSignal): Promise<{ rows: Row[] }>
  subscribe?(onChange: (tx: LatticeTransaction<Row>) => void): () => void
  getRowId(row: Row): string
}

export interface LiveRowsOptions<Row> {
  connection: Connection
  /** The room of the store feed of the rows. */
  room: string
  /** The record type of the rows. The feed of other types does not change the grid. */
  type: string
  /**
   * The row of a resource of the feed. For WarpDrive rows, the record:
   * `resource => store.peekRecord(resource.type, resource.id)`.
   */
  rowOf(resource: Resource): Row
}

/**
 * Adds live updates to a Lattice `DataSource` (for example of `warpDriveDataSource`). Each
 * upsert of `type` in the store feed of `room` is an update of a row that the grid loaded, or
 * else an add. Each delete is a remove. Put the feed in the WarpDrive store too
 * (`sync.subscribe(room)`), so the rows that the grid loads again are new.
 */
export function liveRows<Row, S extends LatticeDataSource<Row>>(
  source: S & LatticeDataSource<Row>,
  options: LiveRowsOptions<Row>,
): S & Required<Pick<LatticeDataSource<Row>, 'subscribe'>> {
  const { connection, room, type, rowOf } = options
  // shortcut: the ids of all loaded rows stay in memory until the grid is gone; upgrade to a
  // count per block when a grid loads very many rows.
  const loaded = new Set<string>()
  const transaction = (op: StoreOp): LatticeTransaction<Row> | undefined => {
    if (op.op === 'delete') {
      if (op.ref.type !== type) return undefined
      loaded.delete(op.ref.id)
      return { v: 1, remove: [op.ref.id] }
    }
    const resources = resourcesOf(op.document).filter(resource => resource.type === type)
    if (resources.length === 0) return undefined
    const tx: LatticeTransaction<Row> = { v: 1 }
    for (const resource of resources) {
      const kind = loaded.has(resource.id) ? 'update' : 'add'
      loaded.add(resource.id)
      ;(tx[kind] ??= []).push(rowOf(resource))
    }
    return tx
  }
  // One feed for all subscribers: `loaded` is the same for each, so each op is read one time.
  const subscribers = new Set<{ onChange(tx: LatticeTransaction<Row>): void }>()
  let stop = () => {}
  const follow = () => {
    const stopFeed = connection.onFeed(room, message => {
      // After the other feed listeners, so `rowOf` reads the record that the store has now.
      queueMicrotask(() => {
        for (const op of message.ops) {
          const tx = transaction(op)
          if (tx) for (const { onChange } of [...subscribers]) onChange(tx)
        }
      })
    })
    const release = connection.retain(room)
    return () => {
      stopFeed()
      release()
    }
  }
  return {
    ...source,
    capabilities: { ...source.capabilities, push: true },
    async getRows(request: RowsRequestLike, signal: AbortSignal) {
      const response = await source.getRows(request, signal)
      for (const row of response.rows) loaded.add(source.getRowId(row))
      return response
    },
    subscribe(onChange: (tx: LatticeTransaction<Row>) => void) {
      const subscriber = { onChange }
      subscribers.add(subscriber)
      if (subscribers.size === 1) stop = follow()
      return () => {
        if (subscribers.delete(subscriber) && subscribers.size === 0) stop()
      }
    },
  }
}

// Presence on cells.

/** A cell of a grid (a row id and a column id), or of a sheet (with `sheet`). */
export interface LatticeCell {
  sheet?: string
  row: string
  col: string
}

/** The key of a cell in the map of `cellPresence`. */
export function cellKey(cell: LatticeCell): string {
  return `${cell.sheet ?? ''}\u0000${cell.row}\u0000${cell.col}`
}

const isObject = (value: JsonValue | undefined): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The `cell` field of a presence state. Remote states are not trusted, so it checks each one. */
function readCell(value: JsonValue | undefined): LatticeCell | undefined {
  if (!isObject(value)) return undefined
  const { sheet, row, col } = value
  if (typeof row !== 'string' || typeof col !== 'string') return undefined
  if (sheet !== undefined && typeof sheet !== 'string') return undefined
  return sheet === undefined ? { row, col } : { sheet, row, col }
}

/**
 * The peers on each cell, by `cellKey`: the presence dots of a grid. A peer is on a cell when its
 * presence state has a valid `cell` field (see `setCell`).
 */
export function cellPresence(peers: readonly PresencePeer[]): Map<string, PresencePeer[]> {
  const cells = new Map<string, PresencePeer[]>()
  for (const peer of peers) {
    const cell = readCell(peer.extra['cell'])
    if (!cell) continue
    const key = cellKey(cell)
    const others = cells.get(key)
    if (others) others.push(peer)
    else cells.set(key, [peer])
  }
  return cells
}

/** Sets the cell that the local user edits, or null. `presence` is a `PresenceRoom`. */
export function setCell(
  presence: { set(fields: JsonObject): void },
  cell: LatticeCell | null,
): void {
  presence.set({ cell: cell ? { ...cell } : null })
}

// The transport bridge.

/** The record type of a Lattice collab message in the store feed of a Dovetail room. */
export const MESSAGE_TYPE = 'lattice-message'

const ROOM_PREFIX = 'lattice:'

/**
 * The room of one Lattice client. The server sends some messages (the snapshot, an ack, a
 * reject) to one client only, and Dovetail sends a feed to each member of a room. So each
 * client has its own room. The client id of a Lattice session is a random id. The doc id and
 * the client id must not have a `:`, so a room name has one meaning only.
 */
export function latticeRoom(docId: string, clientId: string): string {
  if (docId.includes(':') || clientId.includes(':'))
    throw new Error('latticeRoom: a doc id or a client id must not have a `:`')
  return `${ROOM_PREFIX}${docId}:${clientId}`
}

/**
 * The doc id and the client id of a client room, or null for another room. Use it in the host
 * `authorize` hook: allow a `lattice:` room only when the user can open its doc.
 */
export function parseLatticeRoom(room: string): { docId: string; clientId: string } | null {
  if (!room.startsWith(ROOM_PREFIX)) return null
  const parts = room.slice(ROOM_PREFIX.length).split(':')
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null
  return { docId: parts[0], clientId: parts[1] }
}

const envelope = (message: unknown): JsonApiDocument => ({
  data: {
    type: MESSAGE_TYPE,
    id: crypto.randomUUID(),
    attributes: { message: message as JsonValue },
  },
})

/** The calls of a Lattice `CollabSession` that the bridge makes. */
export interface CollabSessionLike {
  receive(message: unknown): void
  open(): void
  close(): void
}

export interface LatticeBridge {
  /** The Lattice `Transport`: give the bridge as `transport` to `new CollabSession`. */
  send(message: unknown): void
  /**
   * Connects the session: it opens after each join of the room, and closes when the connection
   * is not open. Returns a function that stops it and releases the room.
   */
  attach(session: CollabSessionLike): () => void
}

/**
 * The client side of the transport bridge: a Lattice `Transport` over the Dovetail connection,
 * in the room `latticeRoom(docId, clientId)`. The messages do not go through the write queue:
 * a Lattice session keeps its own pending ops and sends them again on `open()`.
 */
export function latticeBridge(connection: Connection, room: string): LatticeBridge {
  return {
    send(message) {
      if (!connection.isOpen) return
      const op: StoreOp = { op: 'upsert', document: envelope(message) }
      // A lost message comes again: the session sends its pending ops on the next `open()`.
      connection.write(crypto.randomUUID(), room, op).catch(() => undefined)
    },
    attach(session) {
      let open = false
      const stopJoin = connection.onJoin(room, () => {
        open = true
        session.open()
      })
      const stopState = connection.onStateChange(() => {
        if (!open || connection.isOpen) return
        open = false
        session.close()
      })
      const stopFeed = connection.onFeed(room, feed => {
        for (const op of feed.ops) {
          if (op.op !== 'upsert') continue
          const data = op.document.data
          if (data && !Array.isArray(data) && data.type === MESSAGE_TYPE)
            session.receive(data.attributes?.['message'])
        }
      })
      const release = connection.retain(room)
      return () => {
        stopJoin()
        stopState()
        stopFeed()
        release()
      }
    },
  }
}

/** The answer of a `handleWrite` hook of `@dovetail-ts/server`. */
export type WriteResultLike =
  | { ok: true; document?: JsonApiDocument }
  | { ok: false; status: number; errors: { status?: string; title?: string }[] }

/** The write of a `handleWrite` hook of `@dovetail-ts/server`. */
export interface WriteLike {
  /** The id of the session that sent the write. */
  session: string
  room: string
  op: StoreOp
}

/** The Lattice doc server (`createDocServer` of `@ember-lattice/server`). */
export interface DocServerLike {
  connect(send: (message: unknown) => void): {
    receive(input: unknown): Promise<void>
    close(): void
  }
}

export interface LatticeServerBridgeOptions<W extends WriteLike> {
  docServer: DocServerLike
  /** The Dovetail server: the bridge sends the Lattice messages to the room of each client. */
  server: { publish(room: string, document: JsonApiDocument): unknown }
  /** Handles the writes that are not Lattice messages. Default: an ack. */
  next?(write: W): WriteResultLike | Promise<WriteResultLike>
}

export interface LatticeServerBridge<W extends WriteLike> {
  /** The `handleWrite` hook of the Dovetail server. */
  handleWrite(write: W): Promise<WriteResultLike>
  /**
   * The `onSessionEnd` hook of the Dovetail server. It closes the Lattice connection of each
   * client room of the session, as the Lattice socket server does when a socket closes. It does
   * not close a connection that a newer session uses (a reconnect can write first).
   */
  onSessionEnd(session: { id: string; rooms: readonly string[] }): void
  /** Closes the Lattice connection of a client room. */
  close(room: string): void
}

/**
 * True when the doc and the client of `message` are the ones of `room`. The host `authorize` hook
 * sees only the room, so a message for another doc or with the id of another client is refused.
 * A presence message has no client id: the Lattice server uses the client of the connection.
 */
function belongsTo(message: JsonValue | undefined, room: string): boolean {
  if (!isObject(message)) return false
  const { docId, clientId } = message
  const parsed = parseLatticeRoom(room)
  if (!parsed || docId !== parsed.docId) return false
  return clientId === undefined || clientId === parsed.clientId
}

/**
 * The server side of the transport bridge. Each client room has one Lattice connection, also
 * after a reconnect, so the session goes on with its seq. The Lattice server parses each
 * message (its trust boundary). The host `authorize` hook must let a user join and write only
 * the `lattice:` rooms of the docs that the user can open.
 */
export function latticeServerBridge<W extends WriteLike>(
  options: LatticeServerBridgeOptions<W>,
): LatticeServerBridge<W> {
  const { docServer, server, next = () => ({ ok: true }) } = options
  // Each client room has one Lattice connection, and the last session that used it.
  const conns = new Map<string, { conn: ReturnType<DocServerLike['connect']>; session: string }>()
  const refuse = (status: number, title: string): WriteResultLike => ({
    ok: false,
    status,
    errors: [{ status: String(status), title }],
  })
  // A function, not a method: the server calls the hooks with no receiver.
  const close = (room: string) => {
    conns.get(room)?.conn.close()
    conns.delete(room)
  }
  return {
    async handleWrite(write) {
      const { op, room } = write
      const data = op.op === 'upsert' ? op.document.data : null
      const isMessage = data && !Array.isArray(data) && data.type === MESSAGE_TYPE
      if (!isMessage) return next(write)
      if (!room.startsWith(ROOM_PREFIX))
        return refuse(403, 'A Lattice message goes only to a lattice: room.')
      const message = data.attributes?.['message']
      if (!belongsTo(message, room))
        return refuse(403, 'A Lattice message must have the doc and the client of its room.')
      let entry = conns.get(room)
      if (!entry) {
        const conn = docServer.connect(message => void server.publish(room, envelope(message)))
        conns.set(room, (entry = { conn, session: write.session }))
      }
      entry.session = write.session
      await entry.conn.receive(message)
      return { ok: true }
    },
    onSessionEnd({ id, rooms }) {
      for (const room of rooms) if (conns.get(room)?.session === id) close(room)
    },
    close,
  }
}
