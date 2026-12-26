# @dovetail-ts/hocuspocus

The Hocuspocus adapter: doc sync and presence for a Yjs document.

Part of [Dovetail](https://ember-workbench.dev/dovetail/).

| Kind        | Supported |
| ----------- | --------- |
| `StoreFeed` | No        |
| `DocSync`   | Yes       |
| `Presence`  | Yes       |

`kinds` has the same list: `['DocSync', 'Presence']`.

## Use

```ts
import { yjsEngine } from '@dovetail-ts/crdt-yjs'
import { hocuspocusSync } from '@dovetail-ts/hocuspocus'

const handle = yjsEngine().create()
const sync = hocuspocusSync(handle, {
  url: 'wss://collab.example.com',
  name: 'notes:42',
  token: () => getToken(),
})

sync.provider.on('synced', () => console.log('synced'))
sync.destroy()
```

`hocuspocusSync(handle, options)` takes the configuration of `HocuspocusProvider`, without
`document` and `awareness`. The handle gives them. Give `url` or a shared `websocketProvider`.

- The provider uses the Yjs document and the awareness of the handle. Presence thus needs no
  bridge, and the Tiptap carets work.
- `destroy()` stops the sync. The provider removes the local awareness state, so the peers see
  that this client left. The handle and its awareness stay usable.

## Yjs only

Hocuspocus supports Yjs only (ADR 0002). A handle of another engine gives an `EngineError`:

```
The Hocuspocus adapter supports the Yjs engine only. This document uses the "loro" engine.
```

## Tests

The unit tests do not open a socket. The live test runs only when `HOCUSPOCUS_URL` names a
Hocuspocus server, for example `ws://127.0.0.1:1234`.
