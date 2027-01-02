# Wire protocol

All Dovetail servers and clients speak one wire protocol, version 1. Version 2 is version 1 and
the `signal` frame of calls. A server speaks version 2 only when the host turns on signals. `@dovetail-ts/protocol`
implements it, with no runtime dependency. The full spec is
[docs/protocol.md](https://github.com/ember-workbench/dovetail/blob/main/docs/protocol.md).

## Frames

Each message is one JSON object with a `type`, sent as one text frame. A transport does not change
frames. Bytes (CRDT updates and state vectors) are standard base64 strings.

## The messages

| Type         | From   | Job                                                                    |
| ------------ | ------ | ---------------------------------------------------------------------- |
| `hello`      | Client | The protocol versions of the client, and the token.                    |
| `welcome`    | Server | The chosen version, the session id and the user.                       |
| `join`       | Client | Joins a room, with the last feed cursor (`since`).                     |
| `leave`      | Client | Leaves a room.                                                         |
| `write`      | Client | One store op.                                                          |
| `ping`       | Client | Asks for a `pong`.                                                     |
| `ack`        | Server | A request is done. A write ack can have the `cursor` and a `document`. |
| `reject`     | Server | The server refused a write: a 4xx `status` and JSON:API `errors`.      |
| `error`      | Server | A protocol error, with a `code` and a `message`.                       |
| `pong`       | Server | The answer to a `ping`.                                                |
| `feed`       | Server | The store ops of a room, with a cursor.                                |
| `doc-sync`   | Both   | Step 1 (a state vector) or step 2 (an update) of a document.           |
| `doc-update` | Both   | One update of a document.                                              |
| `awareness`  | Both   | The awareness state of one client, or null to remove it.               |
| `signal`     | Both   | Version 2: a WebRTC signal to one other session of the room.           |

`join`, `leave`, `write` and `ping` have an `id`. The answer has `ref` set to that id.

## Join a room

```json
{ "type": "join", "id": "r1", "room": "note:1", "since": "c41" }
{ "type": "ack", "ref": "r1", "cursor": "c44" }
```

The server sends the `ack` with the cursor of the room first. When the join has `since`, the feed
after that cursor comes next. When the server cannot send each change after `since`, the `ack` has
`reset: true` and no feed follows. The client must load the data of the room again, and then use
the new cursor. A cursor is opaque to the client.

```json
{ "type": "ack", "ref": "r2", "cursor": "c1764759600000044", "reset": true }
```

## Connect and negotiate the version

```json
{ "type": "hello", "versions": [1], "token": "…", "client": { "name": "dovetail", "version": "1.0.0" } }
{ "type": "welcome", "version": 1, "session": "s-81f2", "user": { "id": "u1" } }
```

The server picks the highest version in both lists (`negotiateVersion`). With no common version,
it sends an `error` with the code `unsupported-version` and closes the connection.

## The trust boundary

The receiver of a frame calls `parseMessage(frame, { from })` before it uses the frame. `from` is
the side that sent the frame. `parseMessage` never throws:

```ts
import { parseMessage } from '@dovetail-ts/protocol'

const result = parseMessage(text, { from: 'server' })
if (result.ok) handle(result.message)
else console.warn(result.error.code, result.error.path, result.error.message)
```

`path` names the first wrong field, for example `ops[0].document.data.type`. These limits apply,
and a host can make them smaller:

| Limit             | Default | Applies to                                                          |
| ----------------- | ------- | ------------------------------------------------------------------- |
| `maxMessageBytes` | 1 MiB   | The UTF-8 size of a frame, before `JSON.parse`.                     |
| `maxNameLength`   | 256     | Rooms, request ids, documents, cursors, sessions, types and ids.    |
| `maxOps`          | 1000    | The ops of one `feed` message.                                      |
| `maxDepth`        | 32      | The nesting of JSON objects and arrays. A cycle is always too deep. |

A failure has the code `too-large` when a limit stops the message, or `invalid-message` for all
other problems. A server answers a failure with an `error` of the same code. A client closes the
connection with the code 1007.

## The error codes

`invalid-message`, `too-large`, `unsupported-version`, `unauthorized`, `forbidden`, `not-joined`,
`rate-limited` and `internal`. A `write`, `doc-update`, `doc-sync` or `awareness` message for a room
that the client did not join gets `not-joined`.

An `error` with a `room` and a `doc` is the refusal of a `doc-update` or a `doc-sync` of that
document. An `error` with a `room` and no `doc` says that the server removed the session from the
room, because the user has no `join` right now (ADR 0045).

## Documents

A room can have CRDT documents, each with a name (`doc`). The server relays the bytes and does not
read them.

```json
{ "type": "doc-sync", "room": "note:1", "doc": "body", "step": 1, "stateVector": "AQLBAQ==" }
{ "type": "doc-sync", "room": "note:1", "doc": "body", "step": 2, "update": "AAEC" }
{ "type": "doc-update", "room": "note:1", "doc": "body", "update": "AAEC", "origin": "s-81f2" }
```

A `doc-update` and a `doc-sync` step 2 change the stored document, so the server calls
`authorize(user, room, 'write')` for each one. A refusal is an `error` with the code `forbidden`.

A server answers step 1 with one step 2 for each stored update, in order. With no stored update,
it sends one step 2 with an empty `update`. A client skips an empty update.

## Awareness

```json
{
  "type": "awareness",
  "room": "note:1",
  "clientId": "s-81f2",
  "state": { "user": { "id": "u1" }, "typing": true }
}
```

The server relays the state to the other members of the room, with `clientId` set to the session
of the sender. When the session has a user, the server sets `state.user.id` to the id of that
user. The other fields are client data.

## Signals

```json
{ "type": "signal", "id": "g1", "room": "meet:42", "to": "s-77aa", "data": { "description": { "type": "offer", "sdp": "…" } } }
{ "type": "signal", "room": "meet:42", "from": "s-81f2", "user": { "id": "u1" }, "data": { "description": { "type": "offer", "sdp": "…" } } }
```

A client of version 2 sends a signal with an `id`, the `room` and the session of the target
(`to`). The server sets `from` and `user`, and gives the signal to the target only. The server
does not store a signal, and does not acknowledge it. A refusal is an `error` with the `ref` of
the signal. The `welcome` of version 2 can have `iceServers`. Read
[Calls](../features/calls.md).

## Notifications

A notification is a `notification` resource on the store feed of the per-user room `user:<id>`
(`userRoom(id)`). The client marks it as read with a `write` of an upsert that sets `readAt`.

- A client `write` can be partial: `type`, `id`, and only the times that change (`readAt`,
  `seenAt`, `archivedAt`). A feed from the server has the full resource.
- The server sets each time only when the stored time is null. A write never clears a time.

The server rules for the per-user room are in [Security](security.md). Read
[Notifications](../features/notifications.md).

## Change the protocol

A change to the protocol needs a new protocol version and a new conformance case. An optional
field that an old receiver can ignore (as `reset` of an `ack`) needs only the case.
`parseMessage` accepts an `ack` with fields that it does not know. Read
[Conformance](conformance.md).
