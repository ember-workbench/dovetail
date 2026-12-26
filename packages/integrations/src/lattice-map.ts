// The Lattice binding of a shared map (ADR 0031): each entry of the map is one row of a grid, a
// board or a timeline.
import type { JsonValue } from '@dovetail-ts/protocol'
import type { LatticeTransaction, RowsRequestLike } from './lattice'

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

/** The rows of a shared map: a read, a write and a remove of one row, and all the rows in order. */
interface MapRows<Row> {
  read(id: string): Row | undefined
  /**
   * Writes a row that `rowOf` reads back, and gives that row. Gives undefined, with no write, for a
   * row that is not valid: a cell edit can give a value of the wrong type, and the map must not
   * get a value that hides the row from each peer.
   */
  write(row: Row): Row | undefined
  remove(id: string): void
  all(): Row[]
}

function mapRows<Row extends { id: string }>(
  map: SharedMapLike,
  options: MapSourceOptions<Row>,
): MapRows<Row> {
  const { rowOf, valueOf, compare, origin } = options
  const byId = (a: Row, b: Row) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  return {
    read(id) {
      const value = map.get(id)
      return value === undefined ? undefined : rowOf(id, value)
    },
    write(row) {
      const value = valueOf(row)
      const valid = rowOf(row.id, value)
      if (valid) map.set(row.id, value, origin)
      return valid
    },
    remove: id => map.delete(id, origin),
    all() {
      const all: Row[] = []
      for (const [id, value] of map.entries()) {
        const row = rowOf(id, value)
        if (row) all.push(row)
      }
      return all.sort(compare ? (a, b) => compare(a, b) || byId(a, b) : byId)
    },
  }
}

type RowResult<Row> = MutateResultLike<Row>['results'][number]

/** The result of a write: the row that the map has now, or an error when the row is not valid. */
const written = <Row>(id: string, row: Row | undefined): RowResult<Row> =>
  row
    ? { status: 'ok', id, row }
    : { status: 'error', id, message: `the row with the id ${id} is not valid` }

/** Runs one op on the map. The value of the map now counts, so an update keeps the edits of peers. */
function applyOp<Row extends { id: string }>(
  rows: MapRows<Row>,
  op: RowOpLike<Row>,
): RowResult<Row> {
  if (op.type === 'add') {
    const { id } = op.row
    if (rows.read(id)) return { status: 'error', id, message: `a row with the id ${id} exists` }
    return written(id, rows.write(op.row))
  }
  const { id } = op
  const row = rows.read(id)
  if (!row) return { status: 'error', id, message: `no row with the id ${id}` }
  if (op.type === 'remove') {
    rows.remove(id)
    return { status: 'ok', id }
  }
  return written(id, rows.write({ ...row, ...op.changes, id }))
}

function mutate<Row extends { id: string }>(
  rows: MapRows<Row>,
  ops: RowOpLike<Row>[],
): MutateResultLike<Row> {
  const results: RowResult<Row>[] = []
  // For each id that an op wrote: was there a row before the batch?
  const before = new Map<string, boolean>()
  for (const op of ops) {
    const result = applyOp(rows, op)
    results.push(result)
    // An add that is done had no row before it. Each other op that is done had one.
    if (result.status === 'ok' && !before.has(result.id)) before.set(result.id, op.type !== 'add')
  }
  return { results, transaction: changeOf(before, before.keys(), rows.read) }
}

/**
 * The change of the rows `ids`, from the map now. `had` says which rows there were before, and gets
 * the rows that there are now. There is one entry for each id: Lattice applies a remove first, then
 * an update, then an add, so two entries on one id give a wrong grid.
 */
function changeOf<Row>(
  had: Map<string, boolean>,
  ids: Iterable<string>,
  read: MapRows<Row>['read'],
): LatticeTransaction<Row> {
  const tx: LatticeTransaction<Row> = { v: 1 }
  for (const id of ids) {
    const row = read(id)
    if (row) {
      ;(tx[had.get(id) ? 'update' : 'add'] ??= []).push(row)
      had.set(id, true)
    } else if (had.get(id)) {
      ;(tx.remove ??= []).push(id)
      had.delete(id)
    }
  }
  return tx
}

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
  const rows = mapRows(map, options)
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
    rows: rows.all,
    getRows(request, signal) {
      if (signal.aborted) return Promise.reject(abortError())
      const all = rows.all()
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
      const known = new Map(rows.all().map(row => [row.id, true]))
      return map.onChange(keys => {
        const tx = changeOf(known, keys, rows.read)
        if (tx.add || tx.update || tx.remove) onChange(tx)
      })
    },
    mutate: ops => Promise.resolve(mutate(rows, ops)),
    async update(id, changes) {
      const [result] = mutate(rows, [{ type: 'update', id, changes }]).results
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
