# Live dashboard tiles

A dashboard shows the numbers of your app: the orders of the day, the revenue, the time of the
checkout. Live dashboard tiles send each number to the users who look at the dashboard, when it
changes. The users do not load the page again, and the page does not poll.

A tile is a `tile` resource in the [store feed](store-feed.md). Thus it needs no new message, and
it works on each transport and on each server. The server side is a board: your code gives it
each value. The client side is `dovetail.tiles()` and two components.

See it in the [stories](https://ember-workbench.dev/dovetail/stories/): `Dovetail/TileGrid/Live` runs a real server in the page.

## The tile resource

```json
{
  "type": "tile",
  "id": "orders",
  "attributes": {
    "label": "Orders today",
    "value": 1204,
    "unit": null,
    "description": "Since midnight",
    "previous": 1100,
    "series": [1040, 1100, 1090, 1150, 1204],
    "status": "ok",
    "position": 1,
    "updatedAt": "2026-12-11T09:00:00.000Z"
  }
}
```

- `value` is a number, or a short text as "Open". It is `null` while the server has no value.
- `previous` is the value to compare with, as the value of the day before. The tile shows the
  change from it. Your code sets it: the board does not.
- `series` has the last numbers, the oldest first, for the small chart. The board adds each
  number that you set, and keeps the last 60.
- `status` is `ok`, `warn`, `critical` or `null`. Your code sets it: the board has no limits.
- `position` is the place of the tile in its dashboard. The smallest number is first.

Each member of the room reads each attribute. Do not put a secret in a tile.

## The room of a dashboard

The tiles of the dashboard `sales` go to the room `dashboard:sales`. Let the `authorize` hook
decide who joins that room (see [Auth hooks](auth-hooks.md)). A tile can go to other rooms:
give `rooms` in place of `dashboard`.

## Rails

```ruby
Dovetail::Rails.tiles.set("orders", dashboard: "sales", label: "Orders today", value: Order.today.count)
```

That line makes the tile. After that, give only what changes. A model callback is a good place:

```ruby
class Order < ApplicationRecord
  after_create_commit { Dovetail::Rails.tiles.increment("orders") }
end
```

- `set(id, ...)` takes `dashboard` or `rooms`, `label`, `value`, `unit`, `description`,
  `previous`, `status`, `position` and `sample: false` (keeps the number out of the series).
- `increment(id, by = 1)` adds to the number of a tile. It gives `nil` when there is no such tile.
- `remove(id)` takes the tile off its rooms. `get(id)` and `list(room)` read the tiles.
- The tiles are in `Rails.cache`, so a worker process and a web process see the same tiles. Use
  a cache that the processes share (Redis, Memcached, Solid Cache). `config.tile_store` sets
  another store, and `config.tile_throttle` sets the interval in seconds.

## Django

```python
from dovetail_django import tiles

tiles.set("orders", dashboard="sales", label="Orders today", value=Order.objects.today().count())
```

A signal is a good place for the changes:

```python
@receiver(post_save, sender=Order)
def count_order(sender, created, **kwargs):
    if created:
        transaction.on_commit(lambda: tiles.increment("orders"))
```

- `tiles.set`, `tiles.increment`, `tiles.remove`, `tiles.get`, `tiles.list` and `tiles.flush` are
  for sync code. `tiles.aset`, `tiles.aincrement`, `tiles.aremove`, `tiles.aget`, `tiles.alist`
  and `tiles.aflush` are for async code.
- The tiles are in the Django cache (`DOVETAIL["CACHE"]`). A worker process sends to the web
  processes through the channel layer, so set `DOVETAIL["CHANNEL_LAYER"]` (see
  [Django](../servers/django.md)).
- `DOVETAIL["TILES"]` has the options of the board: `STORE`, `THROTTLE` and `MAX_SERIES`.

Without Django, use `dovetail_sync.tiles.Board(server)`. It has the same methods, each one a
coroutine.

## Node

```ts
import { tiles } from '@dovetail-ts/server'

const board = tiles(server)

await board.set('orders', { dashboard: 'sales', label: 'Orders today', value: 1204 })
await board.increment('orders')
await board.set('latency', { value: 840, status: 'warn' })
```

- `board.set(id, change)`, `board.increment(id, by)`, `board.remove(id)`, `board.get(id)` and
  `board.list(room)` are the same as on the other servers.
- With more than one process, give each board a `store` that the processes share. A store has
  `save`, `load`, `list` and `delete`.
- The options: `throttleMs` (1000), `maxSeries` (60), `store`, `otel`.

## What each board does

- The first change of a tile goes out at once. After that, a tile sends at most one message in
  each interval (1 second). A value that changes more often goes out at the end of the
  interval, so the users always get the last value. `flush` sends the values that wait.
- A member that joins a room gets the tiles of that room at once, after the `ack` of the join,
  in the order of the dashboard. The boards use a
  [snapshot provider](store-feed.md#snapshot-providers) for this.
- A tile stays until you remove it. In the cache stores, a tile with no change for 7 days goes.
- The cache stores read and write in two steps. Thus `increment` from two processes at the same
  instant can lose one of the two changes. For a counter that must be exact, count in your
  database and give the result to `set`.

## Show the tiles in Ember

`dovetail.tiles(owner, rooms)` gives the tiles of one or more rooms, live, until `owner` is
destroyed:

```gts
import Component from '@glimmer/component'
import { service } from '@ember/service'
import { TileGrid } from '@dovetail-ts/ember'
import type { DovetailService } from '@dovetail-ts/ember'
import { tileRoom } from '@dovetail-ts/protocol'

export default class SalesDashboard extends Component {
  @service('dovetail') declare dovetail: DovetailService

  board = this.dovetail.tiles(this, tileRoom('sales'))

  <template><TileGrid @tiles={{this.board.tiles}} @label='Sales' /></template>
}
```

`LiveTiles` has `tiles` (the tiles of the rooms, in the order of the dashboard, tracked) and
`get(id)`.

The tiles do not go into the WarpDrive store. But when the sync client subscribes to the same
room (`dovetail.subscribe`), the store sink gets the `tile` records too. Use a room that the sync
client does not subscribe to, or give the store a schema for `tile`.

## The components

`<Dovetail::TileGrid>` shows the tiles in a grid, or an empty state. `<Dovetail::Tile>` shows one
tile.

| Argument  | On         | What it does                                                         |
| --------- | ---------- | -------------------------------------------------------------------- |
| `@tiles`  | `TileGrid` | The tiles.                                                           |
| `@tile`   | `Tile`     | The tile.                                                            |
| `@format` | Both       | Gives the text of a number. It gets the number and the tile.         |
| `@label`  | `TileGrid` | The name of the dashboard for a screen reader. Default: "Dashboard". |

- The default format groups the digits in the language of the browser, with two decimal places
  at most. Give `@format` for money or for a duration.
- A tile with `previous` shows the change, as "+104 (+9.5%)". A screen reader gets "Up 104 from
  the value before". The percentage is absent when the value before is 0.
- A tile with two or more numbers in `series` shows a small chart. The chart is decoration: it
  is hidden from a screen reader.
- A tile with the status `warn` or `critical` shows a badge with the text of the status, so the
  status does not come from a color only. A hidden live region says each change of the status
  ("Checkout latency: Warning"), but not each change of the value.
- The block gets the tile. Use it for a link to a report.
- Each string goes through the translator of the app (`translator:main`). The ids start with
  `dovetail.tile.` and `dovetail.tile-grid.`.

## Test with the harnesses

`TileGridHarness` and `TileHarness` of `@dovetail-ts/test-support` read the components. This test
runs a real server in the page (see [Harnesses](../testing/harnesses.md) for
`configureDovetail`):

```ts
const page = inPageServer()
const board = tiles(page.server, { throttleMs: 0 })
const dovetail = await configureDovetail(this.owner, page)
const live = dovetail.tiles(this.owner, tileRoom('sales'))
await render(<template><TileGrid @tiles={{live.tiles}} /></template>)
const grid = new TileGridHarness(ember())
await grid.state.should.equal('empty')

await board.set('orders', { dashboard: 'sales', label: 'Orders today', value: 7 })
await grid.labels.should.deep.equal(['Orders today'])
await board.increment('orders')
await grid.tile(0).value.should.equal('8')

await board.set('orders', { status: 'warn', previous: 4 })
await grid.tile(0).state.should.equal('warn')
await grid.tile(0).delta.should.equal('+4 (+100%)')
await grid.tile(0).announcement.should.equal('Orders today: Warning')
```

## OpenTelemetry and Benchdog

A tile shows a number of your app to the users of your app. It is not telemetry: Benchdog
Observe is the tool for the health of the system. But the two agree, because each board also
records each number that you set as a point of the OpenTelemetry gauge `dovetail.tile.value`,
with the attribute `dovetail.tile.id`.

- Each board uses only the OpenTelemetry API, and only when your app has it. With no
  OpenTelemetry, a board does the same work with no metric.
- The gauge has the id of the tile, and no label, unit, description or text value.
- When the OpenTelemetry SDK of your app sends to Benchdog, the numbers of the tiles show there
  as a metric. Thus an alert in Benchdog and the tile on the dashboard use the same number.

In Node, give the API to the board. In Rails and Django, the board finds it:

```ts
import * as otel from '@opentelemetry/api'

const board = tiles(server, { otel })
```

A Benchdog flag can turn the feature on for some users: check the flag in your code before you
render the grid.
