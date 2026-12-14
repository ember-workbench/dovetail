# Presence

Presence tells each client who else is in a room: the user, the status (`online` or `away`),
the pointer and typing. The state moves in `awareness` messages, and the server does not keep it.

## The Ember components

| Component                     | Arguments                                                         | What it shows                                                     |
| ----------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------- |
| `<Dovetail::Presence>`        | `@room`                                                           | Nothing. It yields the `LivePresence` of the room.                |
| `<Dovetail::AvatarStack>`     | `@presence`, `@max` (5), `@includeSelf` (true), `@allowAvatarUrl` | An avatar for each user, the status dot, and an overflow count.   |
| `<Dovetail::Typing>`          | `@presence`                                                       | `Ana is typing`, `Ana and Ben are typing`, `3 people are typing`. |
| `<Dovetail::LiveCursors>`     | `@presence`, a block                                              | The pointers of the peers over the block, with names.             |
| `<Dovetail::ConnectionBadge>` | `@state`, `@queued` (both from the service)                       | `Online`, `Reconnecting`, `Offline · 3 queued`.                   |
| `<Dovetail::SyncStatus>`      | `@status`, `@queued` (both from the service)                      | `Saved`, `Syncing 3 changes`, `Offline: 3 changes wait`.          |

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
```

`@presence` is a `PresenceSource`: a `state`, and the optional calls `setPointer`, `activity` and
`typing`. A `LivePresence` has this shape. A story or a test can give a plain object.

## Presence in code

In a component, `dovetail.presence(owner, room)` gives a `LivePresence` until `owner` is
destroyed. All owners of a room share one presence room. `LivePresence` has a tracked `state`
(`{ self, peers }`), and `activity()`, `setPointer()`, `typing()`, `stopTyping()` and `set()`.

## One awareness for each room

The `awareness` message has no document name, so a room has one awareness:

- A room with a document: the presence uses the awareness of the document. Call `dovetail.doc()`
  before `dovetail.presence()`. `<Dovetail::Editor @room>` does this, and yields its presence.
- A room with no document: the presence room joins the room and makes its own awareness.

A presence that starts before the document of its room links the awareness two times.

## PresenceRoom

Without Ember, use `PresenceRoom` of `@dovetail-ts/core`:

```ts
import { PresenceRoom } from '@dovetail-ts/core'

const presence = new PresenceRoom({
  connection,
  room: 'board:1',
  user: { id: 'u1', name: 'Ann', color: '#cc3333', avatarUrl: 'https://example.com/ann.png' },
})
const stop = presence.subscribe(state => render(state.self, state.peers))
container.addEventListener('pointermove', event => {
  const box = container.getBoundingClientRect()
  presence.setPointer({ x: event.clientX - box.left, y: event.clientY - box.top })
})
input.addEventListener('input', () => presence.typing())
```

| Option               | Default      | What it does                                                              |
| -------------------- | ------------ | ------------------------------------------------------------------------- |
| `user`               | (required)   | `{ id, name, color, avatarUrl? }`. `color` is a hex color.                |
| `connection`, `room` | none         | A room without a document. The presence room joins it.                    |
| `awareness`          | none         | The awareness of a document (`docSession.handle.awareness`).              |
| `clock`              | `globalThis` | The timers.                                                               |
| `awayAfter`          | `60_000`     | The idle time after which the status is `away`.                           |
| `typingTimeout`      | `3_000`      | The time after the last `typing()` after which typing stops.              |
| `pointerThrottle`    | `50`         | The smallest time between two pointer sends. The last one is always sent. |
| `awarenessRenewal`   | `15_000`     | The time between two sends of the local state.                            |

The Ember service takes `awayAfter`, `typingTimeout`, `pointerThrottle` and `clock` in its
`presence` option.

## The state

- `state` is `{ self, peers }`. Each change makes a new object.
- Each `Presence` has `user`, `status` (`online` or `away`), `typing`, `pointer` (`{ x, y }` or
  null) and `extra` (the other JSON fields). Each peer also has its `clientId`.
- The pointer field is `pointer`, not `cursor`, because the Yjs carets use the awareness field
  `cursor` for the editor selection.
- Remote states are not trusted. `readPresence(state)` checks each one: a state with no valid
  user is not a peer, and a field that is not valid gets its default. Other peers show gray
  (`#6b7280`) for a color that `isHexColor` refuses, and drop an `avatarUrl` that is not an
  absolute `https:` URL.

## How the awareness moves

- After each join, the client sends its local state, because the server sends no states at a
  join.
- When a client that it does not know sends a state, it sends the local state again, so the new
  client gets it.
- It sends the local state again each 15 s, before the awareness timeout of the server (30 s).
- After a `leave`, a disconnect or a timeout, the server sends `state: null` for that client, and
  the others remove it.

In a call, the presence can also go on the data channels of the call, for a lower delay. The
server stays the authority. Read [Calls](calls.md#presence-on-the-data-channels).

## Names, colors and avatars

The name, the color and the avatar URL of a peer come from that peer. They are client data, not
a verified identity. Only `user.id` comes from the server: when the session has a user, the
server sets `state.user.id` to the id that `authenticate` gave, unless an `authorizeAwareness`
hook gives the state. Read [Security](../servers/security.md).

Give each user these values:

- `color`: a `#rrggbb` color, for example `#1d4ed8`. `isHexColor` of `@dovetail-ts/core` accepts
  `#rgb`, `#rgba`, `#rrggbb` and `#rrggbbaa`: use it to check a color in your own code. Another
  value shows as gray (`#6b7280`). The Yjs carets of Tiptap accept only `#rrggbb`.
- `avatarUrl`: an absolute `https:` URL. Other peers drop another URL, also a relative one.

The components check the values again before they use them:

- A name shows only as text.
- A color goes into a style only when `isHexColor` accepts it. Another value, for example
  `url(...)`, shows as gray.
- An avatar URL goes to the image only when it is an `https:` URL. Give `@allowAvatarUrl` (a
  function of the URL that returns true or false) to the avatar stack to use your own policy. An
  avatar with a refused URL shows the initials.

The components use the Joinery tokens. Joinery has no green or amber token, so the status dots
use `--dovetail-online` and `--dovetail-away`. Set them to change the colors.
