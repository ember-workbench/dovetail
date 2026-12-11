---
'@dovetail-ts/protocol': minor
'@dovetail-ts/server': minor
'@dovetail-ts/ember': minor
'@dovetail-ts/test-support': minor
---

Live dashboard tiles (ADR 0036): the server sets the numbers of a dashboard, and the users who
look at it see each change.

- `@dovetail-ts/protocol` has the `tile` resource: `TileResource`, `isTile`, `tileRoom` and
  `tileDelta`.
- `@dovetail-ts/server` has `tiles(server)`, with `set`, `increment`, `remove`, `get`, `list`
  and `flush`, the `TileStore` interface and `MemoryTileStore`. Each number is also a point of
  the OpenTelemetry gauge `dovetail.tile.value`.
- `@dovetail-ts/ember` has `dovetail.tiles(owner, rooms)` (`LiveTiles`), `<Dovetail::TileGrid>`,
  `<Dovetail::Tile>`, `formatTileValue` and `sparkline`.
- `@dovetail-ts/test-support` has `TileGridHarness` and `TileHarness`.

The `dovetail` gem has `Dovetail::Tiles::Board`. The `dovetail-rails` gem has
`Dovetail::Rails.tiles`, with the tiles in `Rails.cache`. `dovetail-sync` has
`dovetail_sync.tiles`, and `dovetail-django` has `dovetail_django.tiles`.
