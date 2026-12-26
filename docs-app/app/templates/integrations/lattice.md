# Lattice

`@dovetail-ts/integrations/lattice` connects Dovetail to Lattice: live rows, rows on a shared map
of a document, presence on cells, and a transport bridge for the Lattice collab layer.

Install Lattice (`@ember-lattice/*`) from npm. The entry types against local interfaces, and the
Lattice classes fit them.

## Live rows

`liveRows(source, { connection, room, type, rowOf })` adds live updates to a Lattice
`DataSource`, for example of `warpDriveDataSource`. The result has `subscribe`, and its
`capabilities.push` is true.

```ts
import { warpDriveDataSource } from '@ember-lattice/data-warp-drive'
import { liveRows } from '@dovetail-ts/integrations/lattice'

const source = liveRows(warpDriveDataSource({ store, buildRequest }), {
  connection,
  room: 'notes',
  type: 'note',
  rowOf: resource => store.peekRecord(resource.type, resource.id),
})
```

- Each upsert of `type` in the store feed of `room` is an `update` of a row that the grid
  loaded, or else an `add`. Each delete is a `remove`. The feed of other types does not change
  the grid.
- The rows go to the grid in a microtask, after the other feed listeners, so `rowOf` reads the
  current record.
- Also call `sync.subscribe(room)`, so the rows that the grid loads again are new.

## Rows on a shared map

`mapSource(map, { rowOf, valueOf, compare, origin })` gives the entries of a shared map of a
document to a Lattice grid, list, board or timeline. The key of an entry is the row id. Each edit
goes back into the map, so it syncs to each peer as an update of the document.

```ts
import { TrackedSharedMap } from '@dovetail-ts/ember'
import { boardMove, mapSource } from '@dovetail-ts/integrations/lattice'

const issues = new TrackedSharedMap(live.handle.map('issues'))
const source = mapSource(issues, {
  rowOf: (id, value) => parseIssue(id, value), // undefined for a value that is not an issue
  valueOf: ({ id, ...issue }) => issue,
  compare: (a, b) => a.rank - b.rank,
  origin: undoScope,
})
const move = boardMove(source, { lane: 'status', rank: 'rank' })
// In the component: `get issues() { return source.rows() }`
```

```hbs
<LatticeBoard
  @items={{this.issues}}
  @label='Issues by status'
  @laneOf={{this.statusOf}}
  @onMove={{this.move}}
  as |b|
>
  <b.Lane @key='todo' @label='To do' />
  <b.Lane @key='done' @label='Done' />
  <b.Card as |issue|>{{issue.title}}</b.Card>
</LatticeBoard>
```

- `rowOf(id, value)` makes the row of an entry. A value from a peer is not trusted: check each
  field, and give `undefined` when the value is not a row. The source then skips the entry.
- `rows()` gives the rows in order: `compare`, then the id. Give it as `@items` to a
  `LatticeBoard`, a `LatticeList` or a `LatticeTimeline`. Over a `TrackedSharedMap`, a template
  that reads `rows()` renders again at each change of the map.
- The source is a Lattice `DataSource` for a grid too. `getRows` gives all the rows, or the rows of
  an offset range. Use it with the client row model (`loadAllRows`), which sorts, filters and
  groups the rows on the client. `subscribe` gives
  each change of the map, here or from a peer, as a transaction.
- `mutate(ops)` and `update(id, changes)` write into the map with `origin`. An update merges its
  changes into the value of the map at the time of the write. An add of an id that exists is an
  error.
- `boardMove(source, { lane, rank })` is the `@onMove` of the board. It writes the new lane and a
  number rank between the two cards at the drop place. When the write fails, the promise rejects,
  and the board returns the card to its old place.
- An edit of a timeline bar is a call to `update` with the new `start` and `end`.
- Each entry is one value, and the last write wins. If two people change two fields of one row at
  the same time, only one of the two changes stays.

## Presence on cells

- `setCell(presenceRoom, { row, col })` sets the cell that the local user edits. Give `null` when
  the user stops. A cell of a sheet also has `sheet`.
- `cellPresence(state.peers)` gives the peers on each cell, by `cellKey(cell)`. Show a dot for
  each peer on the cell.
- `cellPresence` ignores a `cell` field that is not valid, because remote states are not trusted.

Read [Presence](../features/presence.md) for the presence room.

## The transport bridge

The bridge sends the Lattice collab messages through Dovetail, so the app has one connection and
one auth hook. A Lattice message goes as a write of a `lattice-message` record, and comes back on
the store feed.

### The client

Each Lattice client has its own room, `latticeRoom(docId, clientId)`, because the Lattice server
sends some messages (the snapshot, an ack, a reject) to one client.

```ts
import { CollabSession } from '@ember-lattice/collab'
import { latticeBridge, latticeRoom } from '@dovetail-ts/integrations/lattice'

const clientId = crypto.randomUUID()
const bridge = latticeBridge(connection, latticeRoom('sheet-1', clientId))
const session = new CollabSession({ doc, transport: bridge, docId: 'sheet-1', clientId })
const stop = bridge.attach(session)
```

- `attach` opens the session after each join of the room, and closes it when the connection is
  not open. `stop()` stops it and releases the room.
- The messages do not go through the write queue. The session keeps its pending ops and sends
  them again on each `open()`.
- After a reconnect, the missed messages come again. The session ignores the ops that it has.

### The server

`latticeServerBridge({ docServer, server, next })` gives the `handleWrite` hook and the
`onSessionEnd` hook of the [Node server](../servers/node-server.md). A Lattice message goes to the
Lattice doc server, and the other writes go to `next` (default: an ack).

```ts
import { createDocServer } from '@ember-lattice/server'
import { createDovetailServer } from '@dovetail-ts/server'
import { latticeServerBridge, parseLatticeRoom } from '@dovetail-ts/integrations/lattice'

const bridge = latticeServerBridge({
  docServer: createDocServer({ store, engine }),
  server: { publish: (room, document) => dovetail.publish(room, document) },
  next: write => applyWrite(write),
})
const dovetail = createDovetailServer({
  handleWrite: write => bridge.handleWrite(write),
  onSessionEnd: session => bridge.onSessionEnd(session),
  authorize: (user, room) => {
    if (!room.startsWith('lattice:')) return canAccess(user, room)
    const parsed = parseLatticeRoom(room) // { docId, clientId } or null
    return parsed !== null && canOpen(user, parsed.docId)
  },
})
```

- The `authorize` hook must let a user join and write only the `lattice:` rooms of the docs that
  the user can open. `parseLatticeRoom(room)` gives null for a name that is not
  `lattice:<docId>:<clientId>`.
- `latticeRoom(docId, clientId)` throws when an id has a `:`.
- The bridge refuses (403) a Lattice message to a room that is not a `lattice:` room. It also
  refuses a message whose doc and client are not the ones of its room.
- Each client room has one Lattice connection, also after a reconnect, so the session goes on
  with its seq.
- When a connection closes, `onSessionEnd` closes the Lattice connection of each client room of
  that session. It does not close a connection that a newer session uses, because a reconnect can
  write before the end of the old session arrives.
- `bridge.close(room)` closes the Lattice connection of one client room.
- A message is one Dovetail message, so a snapshot must be smaller than `maxMessageBytes`
  (default 1 MB).
