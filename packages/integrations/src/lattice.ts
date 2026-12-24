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
    const data = op.document.data
    const resources = (Array.isArray(data) ? data : data ? [data] : []).filter(
      resource => resource.type === type,
    )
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

// Rows on a shared map.

/** A shared map of a Dovetail document (`SharedMap` of `@dovetail-ts/crdt`, or `TrackedSharedMap`). */
export interface SharedMapLike {
  get(key: string): JsonValue | undefined
  set(key: string, value: JsonValue, origin?: unknown): void
  delete(key: string, origin?: unknown): void
  entries(): [string, JsonValue][]
  onChange(listener: (keys: string[], origin: unknown) => void): () => void
}

/** A write of `DataSource.mutate` of `@ember-lattice/data` (`RowOp`). */
export type RowOpLike<Row> =
  | { type: 'add'; row: Row }
  | { type: 'update'; id: string; changes: Partial<Row> }
  | { type: 'remove'; id: string }

/** The answer of `DataSource.mutate` (`MutateResult`): one result for each op, in order. */
export interface MutateResultLike<Row> {
  results: (
    { status: 'ok'; id: string; row?: Row } | { status: 'error'; id: string; message: string }
  )[]
  transaction: LatticeTransaction<Row>
}

export interface MapSourceOptions<Row> {
  /**
   * The row of an entry, or undefined when the value is not a row. A value from a peer is not
   * trusted, so check each field. The row has the key of the entry as its `id`.
   */
  rowOf(id: string, value: JsonValue): Row | undefined
  /** The value of a row in the map, with no `id`: the key of the entry is the id. */
  valueOf(row: Row): JsonValue
  /**
   * The order of `rows()` and `getRows`. When two rows are equal, the id gives the order.
   * Default: the id order.
   */
  compare?(a: Row, b: Row): number
  /** The origin of each write back, for example the undo scope of the person. */
  origin?: unknown
}

/** A Lattice `DataSource` on a shared map, with the rows for a list, a board or a timeline. */
export interface MapDataSource<Row extends { id: string }> {
  readonly capabilities: {
    readonly sort: false
    readonly filter: false
    readonly group: false
    readonly aggregate: false
    readonly pivot: false
    readonly tree: false
    readonly count: true
    readonly transactions: true
    readonly push: true
  }
  getRowId(row: Row): string
  /** All the rows, or the rows of an offset range. The row model sorts and filters them. */
  getRows(request: RowsRequestLike, signal: AbortSignal): Promise<{ rows: Row[]; count: number }>
  subscribe(onChange: (tx: LatticeTransaction<Row>) => void): () => void
  mutate(ops: RowOpLike<Row>[]): Promise<MutateResultLike<Row>>
  /**
   * The rows now, in order: the `@items` of a board, a list or a timeline. Over a
   * `TrackedSharedMap`, a template that reads them renders again at each change.
   */
  rows(): Row[]
  /** Merges `changes` into the row in the map now. Rejects when the row is not there. */
  update(id: string, changes: Partial<Row>): Promise<Row>
}

const abortError = () => new DOMException('The request was aborted.', 'AbortError')

/**
 * A Lattice data source on the entries of a shared map: each entry is one row, and its key is the
 * row id. Each change of the map (here or from a peer) goes to the subscribers as a transaction,
 * and each edit goes back into the map as an update of the document. Each entry is one value
 * (the last write wins), so two people who change two fields of one row at the same time keep only
 * one of the two changes.
 */
export function mapSource<Row extends { id: string }>(
  map: SharedMapLike,
  options: MapSourceOptions<Row>,
): MapDataSource<Row> {
  const { rowOf, valueOf, compare, origin } = options
  const read = (id: string): Row | undefined => {
    const value = map.get(id)
    return value === undefined ? undefined : rowOf(id, value)
  }
  const rows = (): Row[] => {
    const all: Row[] = []
    for (const [id, value] of map.entries()) {
      const row = rowOf(id, value)
      if (row) all.push(row)
    }
    const byId = (a: Row, b: Row) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    return all.sort(compare ? (a, b) => compare(a, b) || byId(a, b) : byId)
  }
  /**
   * Writes a row that `rowOf` reads back, and gives that row. Gives undefined, with no write, for a
   * row that is not valid: a cell edit can give a value of the wrong type, and the map must not
   * get a value that hides the row from each peer.
   */
  const write = (row: Row): Row | undefined => {
    const value = valueOf(row)
    const valid = rowOf(row.id, value)
    if (valid) map.set(row.id, value, origin)
    return valid
  }
  const mutate = (ops: RowOpLike<Row>[]): MutateResultLike<Row> => {
    const results: MutateResultLike<Row>['results'] = []
    const error = (id: string, message: string) => ({ status: 'error' as const, id, message })
    // For each id that an op wrote: was there a row before the batch?
    const before = new Map<string, boolean>()
    const touch = (id: string, existed: boolean) => {
      if (!before.has(id)) before.set(id, existed)
    }
    for (const op of ops) {
      if (op.type === 'add') {
        const { id } = op.row
        if (read(id)) {
          results.push(error(id, `a row with the id ${id} exists`))
          continue
        }
        const row = write(op.row)
        if (row) touch(id, false)
        results.push(
          row ? { status: 'ok', id, row } : error(id, `the row with the id ${id} is not valid`),
        )
        continue
      }
      // The value of the map now, so an update merges only its changes into the edits of peers.
      const row = read(op.id)
      if (!row) {
        results.push(error(op.id, `no row with the id ${op.id}`))
        continue
      }
      if (op.type === 'remove') {
        touch(op.id, true)
        map.delete(op.id, origin)
        results.push({ status: 'ok', id: op.id })
        continue
      }
      const next = write({ ...row, ...op.changes, id: op.id })
      if (next) touch(op.id, true)
      results.push(
        next
          ? { status: 'ok', id: op.id, row: next }
          : error(op.id, `the row with the id ${op.id} is not valid`),
      )
    }
    // One entry for each id, from the map after the batch: Lattice applies a remove first, then an
    // update, then an add, so two ops on one id in the same list give a wrong grid.
    const transaction: LatticeTransaction<Row> = { v: 1 }
    for (const [id, existed] of before) {
      const row = read(id)
      if (row) (transaction[existed ? 'update' : 'add'] ??= []).push(row)
      else if (existed) (transaction.remove ??= []).push(id)
    }
    return { results, transaction }
  }
  return {
    capabilities: {
      sort: false,
      filter: false,
      group: false,
      aggregate: false,
      pivot: false,
      tree: false,
      count: true,
      transactions: true,
      push: true,
    },
    getRowId: row => row.id,
    rows,
    getRows(request, signal) {
      if (signal.aborted) return Promise.reject(abortError())
      const all = rows()
      // shortcut: a cursor range gets all the rows; read it when a cursor row model uses the source.
      const range = request.range
      const page =
        range && 'start' in range && typeof range.start === 'number'
          ? all.slice(range.start, 'end' in range ? range.end : undefined)
          : all
      return Promise.resolve({ rows: page, count: all.length })
    },
    subscribe(onChange) {
      // The ids that this subscriber has, so a change is an add, an update or a remove.
      const known = new Set(rows().map(row => row.id))
      return map.onChange(keys => {
        const tx: LatticeTransaction<Row> = { v: 1 }
        for (const id of keys) {
          const row = read(id)
          if (row) (tx[known.has(id) ? 'update' : 'add'] ??= []).push(row)
          else if (known.has(id)) (tx.remove ??= []).push(id)
          if (row) known.add(id)
          else known.delete(id)
        }
        if (tx.add || tx.update || tx.remove) onChange(tx)
      })
    },
    mutate: ops => Promise.resolve(mutate(ops)),
    async update(id, changes) {
      const [result] = mutate([{ type: 'update', id, changes }]).results
      if (result?.status !== 'ok') throw new Error(result?.message ?? `no row with the id ${id}`)
      return result.row as Row
    },
  }
}

type KeysOf<Row, V> = { [K in keyof Row]: Row[K] extends V ? K : never }[keyof Row]

export interface BoardMoveOptions<Row> {
  /** The field of a row that is its lane key. */
  lane: KeysOf<Row, JsonValue>
  /** The number field of a row that orders the cards of a lane. Give `compare` on it too. */
  rank: KeysOf<Row, number>
}

/**
 * The `@onMove` of a `LatticeBoard` on a map source: it writes the new lane and a new rank of the
 * card into the map. The promise rejects when the write fails, so the board returns the card to
 * its old place.
 */
export function boardMove<Row extends { id: string }>(
  source: Pick<MapDataSource<Row>, 'rows' | 'update'>,
  options: BoardMoveOptions<Row>,
): (item: Row, toLane: JsonValue, toIndex: number, fromLane: JsonValue) => Promise<void> {
  const { lane, rank } = options
  return async (item, toLane, toIndex) => {
    // `toIndex` is the place after the move, so the card leaves its old place first.
    const cards = source
      .rows()
      .filter(row => row[lane] === toLane && row.id !== item.id)
      .sort((a, b) => (a[rank] as number) - (b[rank] as number))
    const before = cards[toIndex - 1]?.[rank] as number | undefined
    const after = cards[toIndex]?.[rank] as number | undefined
    // shortcut: a number rank halves the gap, so after about 50 moves to one place the gap is too
    // small; change to a string rank (fractional index) when a lane gets that many.
    const next =
      before !== undefined && after !== undefined
        ? (before + after) / 2
        : before !== undefined
          ? before + 1
          : after !== undefined
            ? after - 1
            : 0
    await source.update(item.id, { [lane]: toLane, [rank]: next } as Partial<Row>)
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

/** The `cell` field of a presence state. Remote states are not trusted, so it checks each one. */
function readCell(value: JsonValue | undefined): LatticeCell | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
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
    cells.set(key, [...(cells.get(key) ?? []), peer])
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
  if (typeof message !== 'object' || message === null || Array.isArray(message)) return false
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
