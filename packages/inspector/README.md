# @dovetail-ts/inspector

A development panel for Dovetail. It shows the connection state and its transitions, the rooms,
the write queue, the dead letters, the ledger errors, the presence peers and the sync state of
each document. It uses Joinery components.

Part of [Dovetail](https://ember-workbench.dev/dovetail/).

## Use the panel

Give the panel the `dovetail` service of `@dovetail-ts/ember`:

```gts
import Component from '@glimmer/component'
import { service } from '@ember/service'
import { DovetailInspector } from '@dovetail-ts/inspector'
import type { DovetailService } from '@dovetail-ts/ember'

export default class DevTools extends Component {
  @service declare dovetail: DovetailService
  presence = [this.dovetail.presence(this, 'board:1')]

  <template><DovetailInspector @dovetail={{this.dovetail}} @presence={{this.presence}} /></template>
}
```

| Argument      | What it does                                                                           |
| ------------- | -------------------------------------------------------------------------------------- |
| `@dovetail`   | The `dovetail` service. The panel reads its `connection` and its `sync` client.        |
| `@connection` | A `Connection`, in place of the one of the service.                                    |
| `@sync`       | A `SyncClient`, in place of the one of the service.                                    |
| `@presence`   | The presence rooms to show: each item has `room` and `presence` (a `LivePresence`).    |
| `@docs`       | The doc sessions to show (`DocSession`, or `liveDoc.session`).                         |
| `@snapshot`   | Plain data (an `InspectorSnapshot`) in place of the live objects, for a story or docs. |

The panel reads its arguments one time, when it renders. It stops following the core objects when
it is destroyed. The history starts when the panel renders, and it keeps the last 100
transitions.

The connection does not list its presence rooms and its doc sessions, so give them as arguments.
The panel shows each room with its last feed cursor and its number of holders
(`Connection.holders`): `note:1 @ c3 (2 holders)`.

## The model

`InspectorModel` is the live data of the panel, without the template. It takes the same sources
(`dovetail`, `connection`, `sync`, `presence`, `docs`, and `limit` and `now` for the history) and
copies their state into tracked fields: `connection`, `history`, `rooms`, `sync`, `presence` and
`docs`. Call `destroy()` to stop it.

## The statechart

The connection is a Switchyard statechart. To see the live chart, use `<SwitchyardDebug>` of
`@switchyard-ts/ember/debug` with `@machine={{connection.machine}}`. The README of
`@dovetail-ts/integrations` has the other Switchyard tools.

## Tests

`InspectorHarness` of `@dovetail-ts/test-support` reads the panel: `state()`, `history()`,
`rooms()`, `holders()`, `queued()`, `deadLetters()`, `errors()`, `peers()` and `docs()`.

```ts
const inspector = new InspectorHarness(ember())
await inspector.state.should.equal('offline')
await inspector.queued.should.equal(1)
```
