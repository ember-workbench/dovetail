# @dovetail-ts/integrations

Bindings between Dovetail and the other Workbench libraries: Switchyard, Millwork, Benchdog and
Lattice. Each library has its own entry point. Each library is an optional peer dependency, so
install only the libraries that you use.

Part of [Dovetail](https://ember-workbench.dev/dovetail/).

| Entry                                  | Library                                    |
| -------------------------------------- | ------------------------------------------ |
| `@dovetail-ts/integrations/switchyard` | `@switchyard-ts/core`                      |
| `@dovetail-ts/integrations/millwork`   | `@millwork-ts/core`                        |
| `@dovetail-ts/integrations/benchdog`   | `@benchdog-ts/client`, `@benchdog-ts/core` |
| `@dovetail-ts/integrations/lattice`    | `@ember-lattice/*` (not on npm yet)        |

## Switchyard

The life cycle of a `Connection` is a Switchyard statechart (`ConnectionMachine`), and
`connection.machine` is a Switchyard `Machine`. So the Switchyard tools take it as it is:

```ts
import { toMermaid } from '@switchyard-ts/graph'
import { connectInspector } from '@switchyard-ts/inspector'
import { createBrowserInspector } from '@statelyai/inspect'
import { ConnectionMachine } from '@dovetail-ts/core'

toMermaid(ConnectionMachine) // The diagram of the states.
connectInspector(connection.machine, createBrowserInspector()) // The Stately inspector.
```

In Ember, `<SwitchyardDebug @machine={{connection.machine}} />` of `@switchyard-ts/ember/debug`
shows the live chart. The Dovetail inspector panel (`@dovetail-ts/inspector`) shows the state and the transitions.

The entry adds two functions:

- `readConnection(connection)` gives the state of the connection as plain data: `state`,
  `attempt`, `isOnline`, `session`, `version`, `user`, `error` and `rooms`.
- `transitionLog(connection, { limit, now })` records each transition from now on. Each entry
  has `event` (for example `dropped`), `from`, `to` and `at`. The log keeps the last `limit`
  entries (default 100). It has `entries`, `subscribe(listener)` and `stop()`.

```ts
import { transitionLog } from '@dovetail-ts/integrations/switchyard'

const log = transitionLog(connection)
log.subscribe(() => console.table(log.entries))
```

## Millwork

`millworkCodec(map)` is a `DocumentCodec` for `storeSink(store, { codec })` of
`@dovetail-ts/warp-drive`. For each listed attribute of each pushed resource, it runs
`serialize(hydrate(raw))` of the Millwork codec. The store then gets one wire form. A value
that is not valid becomes `null`, and Millwork reports it to `onInvalid`.

```ts
import { money, uuid } from '@millwork-ts/core'
import { millworkCodec } from '@dovetail-ts/integrations/millwork'
import { storeSink } from '@dovetail-ts/warp-drive'

const codec = millworkCodec({
  invoice: { total: [money, { wire: 'decimal' }], payer: uuid },
})
const sink = storeSink(store, { codec })
```

The codec gives the same document when it runs on its own output. This is necessary, because
the ledger pushes a rollback through the sink again.

`rollbackShapes(ledger, shapesOf)` rolls back the Millwork shapes of a record when the server
rejects a write to it. The ledger puts the server state back in the store, but a shape keeps the
local edit of the user over that state. `shapesOf(ref)` gives the shapes or shape arrays of the
record that the app shows, for example the shape fields of a `checkout` copy.

```ts
import { rollbackShapes } from '@dovetail-ts/integrations/millwork'

const stop = rollbackShapes(sync.ledger, ref =>
  ref.type === 'order' && ref.id === draft.id ? [draft.shipTo, draft.items] : [],
)
```

## Benchdog

### In the browser

`liveFlags(client, connection, environment)` joins the room of the environment
(`benchdogRoom(environment)`). For each change in the room, it calls `client.refresh()`. After a
reconnect, it calls `refresh()` again, because a change can come while the client is offline.
The client then needs no `live: true` and no `/stream` EventSource.

```ts
import { createClient, readPayload } from '@benchdog-ts/client'
import { liveFlags } from '@dovetail-ts/integrations/benchdog'

const benchdog = createClient({ flags, payload: readPayload() })
const stop = liveFlags(benchdog, connection, 'production')
```

### On the server

`dovetailChangeFeed(server)` is a Benchdog `ChangeFeed`. Each `publish(environment)` calls the
listeners of the process and sends a `benchdog-change` document to the room of the environment.

Two wrappers send notifications with `server.notify(user, payload)` of `@dovetail-ts/server`:

- `notifyApprovals(approvalStore, { notify, approvers })`: a new approval request sends
  `benchdog.approval-requested` to each approver, but not to the person who asked. A decision
  sends `benchdog.approval-approved` or `benchdog.approval-rejected` to the person who asked.
- `notifySchedules(flagStore, { notify, recipients })`: a write with the audit action
  `schedule.apply` (from `applyDueSchedules` or `startScheduler`) sends
  `benchdog.schedule-applied` to the recipients.

Benchdog has no list of users, so `approvers(environment)` and `recipients(environment, flag)`
come from the host. A failed notification goes to `onError` (default `console.error`). The
approval or the change stays.

```ts
import { MemoryApprovalStore, startScheduler } from '@benchdog-ts/core'
import { createAdminApi } from '@benchdog-ts/admin-api'
import {
  dovetailChangeFeed,
  notifyApprovals,
  notifySchedules,
} from '@dovetail-ts/integrations/benchdog'

const notify = (user, payload) => dovetail.notify(user, payload)
const store = notifySchedules(flagStore, { notify, recipients: () => ['ops-lead'] })
const api = createAdminApi({
  store,
  feed: dovetailChangeFeed(dovetail),
  approvals: notifyApprovals(new MemoryApprovalStore(), {
    notify,
    approvers: environment => approversOf(environment),
  }),
  // …
})
startScheduler({ store, environments: ['production'] })
```

## Lattice

Lattice is not on npm yet. The entry types against local interfaces, and the Lattice classes fit
them (ADR 0010, ADR 0019).

### Live rows

`liveRows(source, { connection, room, type, rowOf })` adds live updates to a Lattice
`DataSource`, for example of `warpDriveDataSource`. Each upsert of `type` in the store feed of
`room` is an `update` of a row that the grid loaded, or else an `add`. Each delete is a
`remove`. Also put the feed in the WarpDrive store (`sync.subscribe(room)`), so the rows that
the grid loads again are new.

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

### Rows on a shared map

`mapSource(map, { rowOf, valueOf, compare, origin })` gives the entries of a shared map of a
document to a Lattice grid, list, board or timeline (ADR 0031). The key of an entry is the row
id. `rows()` gives the rows in order, for `@items`. `subscribe` gives each change of the map as a
transaction. `mutate` and `update` write each edit back into the map. `boardMove(source, { lane,
rank })` is the `@onMove` of a `LatticeBoard`. Each entry is one value, and the last write wins.

```ts
import { boardMove, mapSource } from '@dovetail-ts/integrations/lattice'

const source = mapSource(new TrackedSharedMap(live.handle.map('issues')), {
  rowOf: (id, value) => parseIssue(id, value),
  valueOf: ({ id, ...issue }) => issue,
  compare: (a, b) => a.rank - b.rank,
})
const move = boardMove(source, { lane: 'status', rank: 'rank' })
```

### Presence on cells

- `setCell(presenceRoom, { row, col })` sets the cell that the local user edits. Give `null`
  when the user stops. A sheet cell also has `sheet`.
- `cellPresence(state.peers)` gives the peers on each cell, by `cellKey(cell)`. Show a dot for
  each peer on the cell. A `cell` field that is not valid is ignored, because remote states are
  not trusted.

### The transport bridge

The bridge sends the Lattice collab messages through Dovetail, so the host has one connection,
one auth hook and one offline state. Each Lattice client has its own room,
`latticeRoom(docId, clientId)`, because the Lattice server sends some messages to one client
only.

```ts
import { CollabSession } from '@ember-lattice/collab'
import { latticeBridge, latticeRoom } from '@dovetail-ts/integrations/lattice'

const clientId = crypto.randomUUID()
const bridge = latticeBridge(connection, latticeRoom('sheet-1', clientId))
const session = new CollabSession({ doc, transport: bridge, docId: 'sheet-1', clientId })
const stop = bridge.attach(session)
```

`attach` opens the session after each join of the room, and closes it when the connection is
not open. The messages do not go through the write queue, because the session sends its pending
ops again on each `open()`.

On the server, `latticeServerBridge({ docServer, server, next })` gives the `handleWrite` hook.
A Lattice message goes to the Lattice doc server, and the other writes go to `next`.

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

- The `authorize` hook must let a user join and write only the `lattice:` rooms of the docs
  that the user can open. Read the doc id with `parseLatticeRoom(room)`. It gives null for a
  room name that is not `lattice:<docId>:<clientId>`. `latticeRoom(docId, clientId)` throws when
  an id has a `:`, so a room name has one meaning only.
- `onSessionEnd: session => bridge.onSessionEnd(session)` is necessary. When a connection
  closes, the bridge closes the Lattice connection of each client room of that session, as the
  Lattice socket server does. It does not close a connection that a newer session uses. A
  reconnect then makes a new Lattice connection, and the client joins again with its seq.
  `bridge.close(room)` closes one client room.
- A message is one Dovetail message, so a snapshot must be smaller than `maxMessageBytes`
  (default 1 MB).
