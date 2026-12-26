# Switchyard

`@dovetail-ts/integrations` has one entry for each Workbench library. Each library is an optional
peer dependency, so install only the libraries that you use. No entry loads its library at run
time.

| Entry                                  | Library                                    |
| -------------------------------------- | ------------------------------------------ |
| `@dovetail-ts/integrations/switchyard` | `@switchyard-ts/core`                      |
| `@dovetail-ts/integrations/millwork`   | `@millwork-ts/core`                        |
| `@dovetail-ts/integrations/benchdog`   | `@benchdog-ts/client`, `@benchdog-ts/core` |
| `@dovetail-ts/integrations/lattice`    | `@ember-lattice/*`                         |

## The connection statechart

The life cycle of a `Connection` is a Switchyard statechart, `ConnectionMachine` of
`@dovetail-ts/core`. `connection.machine` is a Switchyard `Machine`. The states are `idle`,
`connecting`, `open`, `reconnecting`, `offline` and `closed`. Read
[Connection and life cycle](../features/connection.md).

| Event     | From                                 | To                           |
| --------- | ------------------------------------ | ---------------------------- |
| `connect` | `idle`, `closed`                     | `connecting`, or `offline`   |
| `opened`  | `connecting`                         | `open`                       |
| `dropped` | `connecting`, `open`                 | `reconnecting`, or `offline` |
| `failed`  | `connecting`                         | `closed`                     |
| `retry`   | `reconnecting`                       | `connecting`                 |
| `offline` | `connecting`, `open`, `reconnecting` | `offline`                    |
| `online`  | `offline`                            | `connecting`                 |
| `close`   | any state                            | `closed`                     |

`connect` and `dropped` go to `offline` when the device is offline. `failed` is a fatal error, for
example no common protocol version. The connection does not retry after it.

## The Switchyard tools

Switchyard tools take the machine as it is:

```ts
import { toMermaid } from '@switchyard-ts/graph'
import { ConnectionMachine } from '@dovetail-ts/core'

toMermaid(ConnectionMachine) // The diagram of the states.
```

In Ember, `<SwitchyardDebug @machine={{connection.machine}} />` of `@switchyard-ts/ember/debug`
shows the live chart.

For the Stately inspector, install `@switchyard-ts/inspector` and `@statelyai/inspect`:

```ts
import { connectInspector } from '@switchyard-ts/inspector'
import { createBrowserInspector } from '@statelyai/inspect'

connectInspector(connection.machine, createBrowserInspector())
```

## readConnection

`readConnection(connection)` gives the state of the connection as plain data:

| Field      | What it is                                                   |
| ---------- | ------------------------------------------------------------ |
| `state`    | The state of the statechart.                                 |
| `attempt`  | The number of failed attempts since the last open.           |
| `isOnline` | True when the device is online.                              |
| `session`  | The session id of the `welcome`, or undefined.               |
| `version`  | The protocol version of the `welcome`, or undefined.         |
| `user`     | The user of the `welcome`, or undefined.                     |
| `error`    | The last error (`code` and `message`), or undefined.         |
| `rooms`    | The rooms that the connection joins, also after a reconnect. |

## transitionLog

`transitionLog(connection, { limit, now })` records each transition from now on. Each entry has
`event` (for example `dropped`), `from`, `to` and `at`. `at` comes from `now` (default
`Date.now`). The log keeps the last `limit` entries (default 100).

```ts
import { transitionLog } from '@dovetail-ts/integrations/switchyard'

const log = transitionLog(connection)
log.subscribe(() => console.table(log.entries))
```

- `entries` gives the transitions, oldest first. Each change makes a new array.
- `subscribe(listener)` calls the listener after each new entry. It gives a function that stops
  it.
- `stop()` stops the log. The entries stay.

The [Inspector](../testing/inspector.md) panel uses `readConnection` and `transitionLog`.
