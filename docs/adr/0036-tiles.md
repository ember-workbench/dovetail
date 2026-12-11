# 0036: Live dashboard tiles

Date: 2026-12-11. State: accepted.

## Context

The maintainer asked for live dashboard tiles as a module (ADR 0030): the users of a dashboard
see its numbers change, and the code drops into a Rails, Django or Node app. The module must
use OpenTelemetry and work with Benchdog. Benchdog Observe also shows numbers on dashboards, so
the module needs a clear line between the two.

## Decision

- A tile is a `tile` resource in the store feed. `@dovetail-ts/protocol` has the contract:
  `TileResource`, `isTile`, `tileRoom` and `tileDelta`. The wire protocol has no new message.
- A tile has a label, a value (a number, a short text or null), a unit, a description, the
  value before, a series of the last numbers, a status (`ok`, `warn`, `critical` or null), a
  position and the time of its last change.
- The tiles of the dashboard `sales` go to the room `dashboard:sales`. The `authorize` hook
  decides who joins. A tile can go to other rooms.
- The app pushes each value: `set`, `increment` and `remove` on a board. The board does not
  read a database, does not run a query on a timer, and has no limits for the status. The app
  knows when a number changes, and the code of the app is the one place for its rules.
- A tile shows a number of the app to the users of the app. It is not telemetry: Benchdog
  Observe is the tool for the health of the system. So that the two agree, each board records
  each number as a point of the OpenTelemetry gauge `dovetail.tile.value`, with the attribute
  `dovetail.tile.id` only. A board uses only the OpenTelemetry API, and only when the app has it.
- The first change of a tile goes out at once. After that, a tile sends at most one message in
  each interval (1 second by default), and the last value goes out at the end of the interval.
  The store always has the last value.
- The board keeps the last 60 numbers of a tile in `series` (120 at most), so a client that
  joins shows the small chart at once. The series is not a history: the app keeps that.
- A member that joins gets the tiles of the room from a snapshot provider, in the order of the
  dashboard.
- Rails and Django keep the tiles in the cache of the framework, as the jobs do (ADR 0030), so
  the module needs no migration. Node has a `TileStore` interface and a memory store.
- The client has `dovetail.tiles(owner, rooms)` (`LiveTiles`), `<Dovetail::TileGrid>` and
  `<Dovetail::Tile>`. The chart is an inline SVG line, so the module adds no chart library.
- A tile with the status `warn` or `critical` shows a badge with text, and a hidden live region
  says each change of the status. It does not say each change of the value.

## Consequences

- The cache stores read and write in two steps. `increment` from two processes at the same
  instant can lose one of the two changes, and two new tiles of one room at the same instant
  can lose one of them from the list of the room until its next change. An app that needs an
  exact counter counts in its database and gives the result to `set`. The guide says so.
- The throttle is for each process. Two processes that change one tile can send two messages
  in one interval.
- The timer of the throttle is in the memory of the process. A process that stops in an
  interval does not send the value that waits. The store has it, so a member that joins later
  gets it, and the next change sends it.
- In the cache stores, a tile with no change for 7 days goes.
- The module has no editor for dashboards, no time ranges and no history. A tile is one number
  and its last values.
- The gauge has one time series for each tile id. An app with many thousands of tiles makes
  as many series in its metrics store.
