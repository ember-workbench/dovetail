# @dovetail-ts/ember

Dovetail for Ember: the `dovetail` service, the live objects of a room, and the Joinery-based
presence and status components.

Part of [Dovetail](https://ember-workbench.dev/dovetail/). Not released yet.

## Configure the service

Call `configure()` one time, for example in the application route. The service makes the
connection and connects. With a `sink`, it also starts the sync client (the optimistic ledger
and the offline queue).

```ts
import Route from '@ember/routing/route'
import { service } from '@ember/service'
import type { DovetailService } from '@dovetail-ts/ember'
import { WebSocketTransport } from '@dovetail-ts/transport-ws'
import { storeSink } from '@dovetail-ts/warp-drive'

export default class ApplicationRoute extends Route {
  @service declare dovetail: DovetailService
  @service declare store: Store
  @service declare session: Session

  async beforeModel() {
    await this.dovetail.configure({
      transport: () => new WebSocketTransport({ url: 'wss://example.com/dovetail/ws' }),
      getToken: () => this.session.token,
      user: { id: 'u1', name: 'Ana Lima', color: '#1d4ed8' },
      sink: storeSink(this.store),
    })
  }
}
```

| Option       | Default                     | What it does                                                                        |
| ------------ | --------------------------- | ----------------------------------------------------------------------------------- |
| `transport`  | (required)                  | Makes a new transport for each attempt.                                             |
| `getToken`   | none                        | The auth hook. The connection calls it before each attempt.                         |
| `user`       | (required)                  | `{ id, name, color, avatarUrl? }`: the avatars, the pointers and the carets.        |
| `sink`       | none                        | Where the store feed goes. Without it, there are no writes and no queue.            |
| `queue`      | a `WriteQueue` on IndexedDB | The offline write queue.                                                            |
| `docStorage` | `IndexedDBDocStorage`       | Where the local doc updates wait until the server has them.                         |
| `dbName`     | `dovetail`                  | The name of the IndexedDB database.                                                 |
| `connection` | none                        | The other `Connection` options: `network`, `clock`, `heartbeatInterval`, ….         |
| `sync`       | none                        | The other `SyncClient` options: `locks`, `channel`, `lockName`, `backoff`, ….       |
| `presence`   | none                        | The timings of each presence room: `awayAfter`, `typingTimeout`, `pointerThrottle`. |

The tracked state of the service:

- `connectionState`: `idle`, `connecting`, `open`, `reconnecting`, `offline` or `closed`.
- `status`: `online`, `connecting`, `reconnecting` or `offline`. The components show it.
- `online`, `queued`, `deadLetters` and `errors`.
- `connection` and `sync`: the core objects.

The methods:

- `write(room, op)`, `retry(id)` and `discard(id)`: the sync client.
- `subscribe(owner, room)`: puts the store feed of the room in the store until `owner` is
  destroyed.
- `presence(owner, room)`: a `LivePresence` until `owner` is destroyed. All owners of a room
  share one presence room.
- `doc(owner, room, engine, { doc })`: a `LiveDoc`, a CRDT document that a `DocSession` syncs
  until `owner` is destroyed. The default document name is `body`.

For a room with a document, call `doc()` before `presence()`. Then the presence uses the
awareness of the document, and the room has one awareness.

```ts
import Component from '@glimmer/component'
import { service } from '@ember/service'
import type { DovetailService } from '@dovetail-ts/ember'

export default class Board extends Component {
  @service declare dovetail: DovetailService
  presence = this.dovetail.presence(this, 'board:1')
}
```

`LivePresence` has a tracked `state` (`{ self, peers }`), and `activity()`, `setPointer()`,
`typing()`, `stopTyping()` and `set()`. `LiveDoc` has `handle`, a tracked `synced` and `started`, `session`
and `ready`.

## The file outbox

The service `dovetail-outbox` is a tracked `FileOutbox` of `@dovetail-ts/core` (ADR 0044): files
that wait in IndexedDB until the app sent them. It does not need the `dovetail` service.

```ts
import Route from '@ember/routing/route'
import { service } from '@ember/service'
import type { DovetailOutboxService } from '@dovetail-ts/ember'

export default class ApplicationRoute extends Route {
  @service('dovetail-outbox') declare outbox: DovetailOutboxService

  async beforeModel() {
    await this.outbox.configure({ send: (file, context) => upload(file, context) })
  }
}
```

- `configure({ send, dbName })` opens the database (`dovetail-outbox` by default) and starts the
  outbox. Call it one time. It also takes the other options of `FileOutbox`: `network`, `backoff`,
  `locks` and more. The README of `@dovetail-ts/core` has the rules of `send`.
- The tracked state: `files`, `sent`, `counts`, `progress`, `online` and `leader`.
- The methods: `add(files, options)`, `retry(id)`, `discard(id)` and `blob(id)`. `add` rejects with
  an `OutboxQuotaError` when the storage is full.
- The events: `onSent`, `onDead` and `onBatchDrained`. Each one returns a function that stops it.
  Add a listener after `configure()`.

```hbs
{{#each this.outbox.files key='id' as |file|}}
  <p>{{file.name}}: {{file.state}}</p>
{{/each}}
```

## The components

Import a component from `@dovetail-ts/ember`, or use its classic name
(`<Dovetail::AvatarStack>`). The editor has its own entry: `@dovetail-ts/ember/editor`.

| Component                     | Arguments                                                         | What it shows                                                     |
| ----------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------- |
| `<Dovetail::Presence>`        | `@room`                                                           | Nothing. It yields the `LivePresence` of the room.                |
| `<Dovetail::AvatarStack>`     | `@presence`, `@max` (5), `@includeSelf` (true), `@allowAvatarUrl` | An avatar for each user, the status dot, and an overflow count.   |
| `<Dovetail::Typing>`          | `@presence`                                                       | `Ana is typing`, `Ana and Ben are typing`, `3 people are typing`. |
| `<Dovetail::LiveCursors>`     | `@presence`, a block                                              | The pointers of the peers over the block, with names.             |
| `<Dovetail::ConnectionBadge>` | `@state`, `@queued` (both from the service)                       | `Online`, `Reconnecting`, `Offline · 3 queued`.                   |
| `<Dovetail::SyncStatus>`      | `@status`, `@queued` (both from the service)                      | `Saved`, `Syncing 3 changes`, `Offline: 3 changes wait`.          |
| `<Dovetail::DeadLetters>`     | `@deadLetters`, `@onRetry`, `@onDiscard`                          | The refused writes, each with Retry and Discard.                  |
| `<Dovetail::Editor>`          | `@room` or `@doc` with `@user`, `@engine`, `@binding`, `@label`   | A Tiptap editor that co-edits the document, with remote carets.   |

```hbs
<Dovetail::Presence @room='board:1' as |presence|>
  <Dovetail::AvatarStack @presence={{presence}} @max={{4}} />
  <Dovetail::LiveCursors @presence={{presence}}>
    <MyBoard />
  </Dovetail::LiveCursors>
  <Dovetail::Typing @presence={{presence}} />
</Dovetail::Presence>

<Dovetail::ConnectionBadge />
<Dovetail::SyncStatus />
<Dovetail::DeadLetters />
```

- `@presence` is a `PresenceSource`: a `state`, and the optional calls `setPointer`,
  `activity` and `typing`. A `LivePresence` has this shape.
- The core adds no DOM listeners. `LiveCursors` sends the pointer of the local user, as a
  fraction (0 to 1) of the size of its box. For typing, call `presence.typing()` in the input
  handler of your text field.
- The status components are live regions (`role="status"`). The typing indicator stays in the
  page when it is empty, so a screen reader reads each change.
- Each avatar is a button: the name shows in a tooltip on hover and on keyboard focus.
- The components hide their screen reader text (the avatar labels, the count of
  `DeadLetters`) with an inline style. The host needs no `.sr-only` class and no addon CSS.

### The editor

```gts
import { Button } from '@ember-joinery/ember'
import { Editor } from '@dovetail-ts/ember/editor'

<template>
  <Editor @room='note:1' @label='Note' as |editor|>
    <Dovetail::AvatarStack @presence={{editor.presence}} />
    <Button
      @variant='outline'
      type='button'
      {{on 'click' (fn editor.features.versions.create 'Draft')}}
    >Keep a version</Button>
  </Editor>
</template>
```

- With `@room`, the editor gets the document from the service (`dovetail.doc`), with the Yjs
  engine by default (`@engine` changes it), and the presence of the room.
- With `@doc` (a `LiveDoc`) and `@user`, it uses a document of your own, for example on a
  second connection.
- It yields `presence`, `features` (the `threads`, `versions`, `undo` and `redo` of
  `@dovetail-ts/tiptap`) and `editor`, the Tiptap editor. `editor` is undefined until the editor
  starts with the doc session. Do not destroy it: the component does.
- `@extensions` adds Tiptap extensions of the app (a list) after StarterKit and the Dovetail
  extension. They cannot replace these two: do not give an extension with the name of an
  extension of StarterKit or of Dovetail. Give the same list on each render: a new list makes a
  new Tiptap editor.
- `data-state` is `loading` until the doc session starts, then `syncing`, and `synced` when the
  server has each local change. The text box shows when the session starts. A local edit
  before the start is not lost, but an editor that mounts before it makes the carets of the
  peers flaky in the tests (ADR 0020).

### The colors

The name, the color and the avatar URL of a peer come from that peer, so the components do not
trust them:

- A name shows only as text.
- A color goes into a style only when it is a hex color (`#rgb`, `#rgba`, `#rrggbb` or
  `#rrggbbaa`). Another value, for example `url(...)`, shows as gray. Use hex colors.
- An avatar URL goes to the image only when it is an `https:` URL. A relative URL, for example
  `/ann.png`, passes on an `https:` page. Give `@allowAvatarUrl` (a function of the URL that
  returns true or false) to the avatar stack to use your own policy. An avatar with a refused
  URL shows the initials.

The components use the Joinery tokens. Joinery has no green or amber token, so the status dots
use `--dovetail-online` and `--dovetail-away`. Set them to change the colors.

## Translate the strings

Each string that the components show is in `messages` (also at `@dovetail-ts/ember/messages`), in the
[msgid](https://github.com/joegaudet/msgid) shape. Register a msgid translator as
`translator:main` to show the strings in the language of the app. Without a translator, the
components show English. An argument such as `@label` has priority over the translator.

```ts
owner.register('translator:main', translator, { instantiate: false })
```

## Tests

Each component has a harness in `@dovetail-ts/test-support`: `ConnectionBadgeHarness`,
`SyncStatusHarness`, `AvatarStackHarness`, `TypingHarness`, `LiveCursorsHarness`,
`DeadLettersHarness` and `EditorHarness`.

```ts
import { ember } from '@harnessed-ts/ember'
import { ConnectionBadgeHarness } from '@dovetail-ts/test-support'

const badge = new ConnectionBadgeHarness(ember())
await badge.state.should.equal('offline')
await badge.text.should.equal('Offline · 3 queued')
```
