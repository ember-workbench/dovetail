# The Dovetail wire protocol, versions 1 and 2

This document is the spec of ADR 0001 and of the notification parts of ADR 0009.
`@dovetail-ts/protocol` implements it. Each server (the Node server and the Rails gem) must pass
`@dovetail-ts/conformance`. A change to this protocol needs a new protocol version and a new
conformance case. An optional field that an old receiver can ignore is not a change of version
(ADR 0024), but it needs a conformance case too.

Version 2 is version 1 with the `signal` frame and the optional field `iceServers` of `welcome`
(ADR 0033). A server speaks version 2 only when its host turns signals on. Each other server
speaks version 1 only, and each rule of version 1 stays the same in version 2.

## Frames

Each message is one JSON object, sent as one text frame. Each message has a `type`. A
transport (WebSocket, SSE, Socket.IO, ActionCable or the fake transport of the tests) moves
frames and does not change them.

On Socket.IO (ADR 0032), each frame is the string argument of a `frame` event, both ways.
Socket.IO has no close codes: the side that closes sends a `close` event with
`{ "code": 1008, "reason": "..." }`, and then it disconnects. A disconnect with no `close` event
has the code 1006.

Bytes (CRDT updates and state vectors) are standard base64 strings.

## The trust boundary

The receiver of a frame calls `parseMessage(frame, { from })` before it uses the frame. `from` is
the side that sent the frame: a server parses with `from: 'client'`, and a client parses with
`from: 'server'`. `parseMessage` never throws. It gives `{ ok: true, message }` or
`{ ok: false, error: { code, path, message } }`. `path` names the first wrong field, for example
`ops[0].document.data.type`.

`parseMessage` applies these limits. A host can make them smaller.

| Limit             | Default | Applies to                                                          |
| ----------------- | ------- | ------------------------------------------------------------------- |
| `maxMessageBytes` | 1 MiB   | The UTF-8 size of a frame, before `JSON.parse`.                     |
| `maxNameLength`   | 256     | Rooms, request ids, documents, cursors, sessions, types and ids.    |
| `maxOps`          | 1000    | The ops of one `feed` message.                                      |
| `maxDepth`        | 32      | The nesting of JSON objects and arrays. A cycle is always too deep. |

A failure has the code `too-large` when a limit stops the message, or `invalid-message` for all
other problems. A server answers a failure with an `error` message of the same code. A client
closes the connection with the WebSocket code 1007.

## Connection and version

1. The client sends `hello` with the protocol versions that it knows, and the token of the host
   `getToken()` hook (ADR 0007). A server with an `authenticate` hook refuses a missing or blank
   token with `unauthorized`, before it calls the hook, unless the host allows anonymous users.
2. The server picks the highest version in both lists (`negotiateVersion`). It answers `welcome`
   with that version and a session id. With no common version, it sends an `error` with the code
   `unsupported-version` and closes the connection.
3. A client sends `versions: [1, 2]`. A server with signals off picks 1, and an old server
   also picks 1. A server sends a frame of version 2 only to a session of version 2.

```json
{ "type": "hello", "versions": [1], "token": "…", "client": { "name": "dovetail", "version": "1.0.0" } }
{ "type": "welcome", "version": 1, "session": "s-81f2", "user": { "id": "u1" } }
```

In version 2, `welcome` can have `iceServers`: the STUN and TURN servers for calls, in the
shape of `RTCIceServer` (`urls`, and an optional `username` and `credential`). The host hook
`iceServers` gives them, once for each connection, after `authenticate`. Dovetail has no default
ICE server.

```json
{
  "type": "welcome",
  "version": 2,
  "session": "s-81f2",
  "iceServers": [
    { "urls": ["turn:turn.example.com:3478"], "username": "1765450000:u1", "credential": "…" }
  ]
}
```

`ping` (with an `id`) asks the server for a `pong` (with `ref` set to that id).

## Requests and answers

`join`, `leave`, `write` and `ping` have an `id` that the client chooses. The answer has `ref`
set to that id.

| Answer   | When                                                                                      |
| -------- | ----------------------------------------------------------------------------------------- |
| `ack`    | The request is done. A write ack can have the `cursor` and the server `document`.         |
| `reject` | The server refused a write. It has a 4xx `status` and JSON:API `errors`.                  |
| `error`  | A protocol error, with a `code` and a `message`. `ref` is there when a request caused it. |

The error codes are `invalid-message`, `too-large`, `unsupported-version`, `unauthorized`,
`forbidden`, `not-joined`, `rate-limited` and `internal`.

An `error` can have two more fields (ADR 0045). A client that does not know them ignores them.

- `room` and `doc`: the server refused a `doc-update` or a `doc-sync` of that document. These
  messages have no `id`, so the error has no `ref`.
- `room` with no `doc`: the server removed the session from that room. Read [Rooms](#rooms).

An error of an `awareness` message has no `room`, because it is not a removal.

```json
{
  "type": "error",
  "code": "forbidden",
  "room": "note:1",
  "doc": "body",
  "message": "You cannot write to this room."
}
```

## Rooms

`join` adds the client to a room. `since` is the last feed cursor that the client has. The
server then sends the changes after that cursor in `feed` messages. `leave` removes the client
from the room. A `write`, `doc-update`, `doc-sync` or `awareness` message for a room that the
client did not join gets an `error` with the code `not-joined`.

The server calls the host `authorize(user, room, action)` hook for each join, with the action
`join`. It calls the hook with the action `write` for each `write`, each `doc-update` and each
`doc-sync` step 2, because each one changes the room (ADR 0007, ADR 0024). A refusal is an
`error` with the code `forbidden`. The server does not store or relay a refused update.

```json
{ "type": "join", "id": "r1", "room": "note:1", "since": "c41" }
{ "type": "ack", "ref": "r1", "cursor": "c44" }
```

A server can ask for the join right again later. It then removes a session with no right from
the room, and sends an `error` with the `room` and no `ref`. The code is `forbidden`, or
`internal` when the hook failed. The session gets nothing more of the room, and the other members
get its null awareness state. The client can send a `join` again: after `forbidden`, when the user
has the right again, and after `internal`, after a backoff.

```json
{
  "type": "error",
  "code": "forbidden",
  "room": "note:1",
  "message": "You cannot read this room now."
}
```

When the server cannot send each change after `since` (its history of the room is shorter, it
forgot the room, or it restarted), the `ack` has `reset: true` and `cursor` is the current
cursor. No feed comes after it. The client must load the data of the room again, and then use
the new cursor. A cursor is opaque to the client.

```json
{ "type": "join", "id": "r2", "room": "note:1", "since": "c3" }
{ "type": "ack", "ref": "r2", "cursor": "c1764759600000044", "reset": true }
```

`reset` is an addition to version 1. `parseMessage` accepts an `ack` with more fields, so a
client that does not know `reset` ignores it, as before.

## The store feed

The server sends store changes for a room in `feed` messages, in server order. Each op is an
`upsert` of a JSON:API document, or a `delete` of one record. The client puts each document in
the store with `store.push` (ADR 0004). `cursor` marks the position after the ops.

```json
{
  "type": "feed",
  "room": "note:1",
  "cursor": "c45",
  "ops": [
    {
      "op": "upsert",
      "document": { "data": { "type": "note", "id": "1", "attributes": { "title": "Plan" } } }
    },
    { "op": "delete", "ref": { "type": "note", "id": "2" } }
  ]
}
```

A document has `data` (a resource, a list of resources or null), and can have `included` and
`meta`. Each resource has a `type` and an `id`. Its `attributes`, `relationships`, `links` and
`meta` are JSON objects.

## Writes

The optimistic ledger sends each local change as a `write` with one op. The server answers:

- `ack`, with the server `document` of the record when the server changed it. Pending changes
  rebase on that state.
- `reject`, with a 4xx `status` and JSON:API `errors`. The client rolls the change back and shows
  the error. The offline queue puts a rejected write in the dead-letter list (ADR 0005).

```json
{ "type": "write", "id": "w7", "room": "note:1", "op": { "op": "upsert", "document": { "data": { "type": "note", "id": "1", "attributes": { "title": "" } } } } }
{ "type": "reject", "ref": "w7", "status": 422, "errors": [{ "status": "422", "title": "Invalid", "source": { "pointer": "/data/attributes/title" } }] }
```

## Documents (CRDT)

A room can have CRDT documents, each with a name (`doc`). The bytes are the bytes of the engine
of the `DocEngine` (ADR 0002). The server relays them and does not read them, except in `changeDoc` (ADR 0030).

- `doc-sync` step 1 sends the `stateVector` of the sender.
- `doc-sync` step 2 answers with the `update` that the other side does not have.
- `doc-update` sends one update. The server relays it to the other members of the room, with
  `origin` set to the session of the sender.
- An update that the server made (`changeDoc`, ADR 0030) goes to each member of the room, with
  `origin` set to `server`.

```json
{ "type": "doc-sync", "room": "note:1", "doc": "body", "step": 1, "stateVector": "AQLBAQ==" }
{ "type": "doc-sync", "room": "note:1", "doc": "body", "step": 2, "update": "AAEC" }
{ "type": "doc-update", "room": "note:1", "doc": "body", "update": "AAEC", "origin": "s-81f2" }
```

## Awareness

`awareness` sends the state of one client in a room: the user, the status, the cursor and
typing. The state is a JSON object, or null to remove it. The server relays it to the other
members of the room, with `clientId` set to the session of the sender. A server can change the
state before the relay, or refuse it with `forbidden`. When the session has a user and
`state.user` is an object, the server sets `state.user.id` to the id of that user. The other
fields (a name, a color) are client data.

```json
{
  "type": "awareness",
  "room": "note:1",
  "clientId": "s-81f2",
  "state": { "user": { "id": "u1" }, "typing": true }
}
```

## Signals (version 2)

`signal` sends a short message from one peer to one other peer in the same room. A call (the
package `@dovetail-ts/call`) sends its WebRTC offers, answers and ICE candidates with it. The
server relays the frame and does not store it. The server does not read `data`.

```json
{ "type": "signal", "id": "g1", "room": "meet:42", "to": "s-3c1f", "data": { "…": "…" } }
{ "type": "signal", "room": "meet:42", "from": "s-81f2", "user": { "id": "u1" }, "data": { "…": "…" } }
```

- A client sends `id`, `room`, `to` (the session of the target) and `data` (a JSON object).
- The server sends `room`, `from` (the session of the sender), `user` (the user of the sender,
  when it has one) and `data`. The server sets `from` and `user`, and ignores the values of the
  client. A receiver can thus trust them.
- There is no broadcast. A peer finds the session ids of the other peers in awareness
  (`clientId`).
- The server does not acknowledge a signal. Only a refusal has an answer: an `error` with `ref`.

The server checks each signal in this order:

| Check                                                                 | Refusal                   |
| --------------------------------------------------------------------- | ------------------------- |
| The session has version 2, and the frame has an `id` and a `to`.      | `invalid-message`         |
| The sender joined `room` (FR-C1).                                     | `not-joined`              |
| The UTF-8 size of `JSON.stringify(data)` is at most `maxSignalBytes`. | `too-large`               |
| The rate of the signals of the connection (`maxSignalsPerSecond`).    | `rate-limited`            |
| The host `signals` option allows signals in `room` for the user.      | `forbidden`               |
| The target is a member of `room` on this server, with version 2.      | None: the server drops it |

A server sends no error for a missing target. With more than one server, a server cannot know
if the target exists on another server, and a peer must not test which session ids exist. The
call core finds a lost peer by the end of its awareness state and by a timeout.

The defaults of the Node server are `maxSignalBytes` 16 384, `maxSignalsPerSecond` 20 and
`signalBurst` 60. A signal also counts in the frame limit of the connection. A signal needs no
`write` right: it changes no state of the room. The join right of the sender applies, as for
awareness. In this release, only the Node server (WebSocket, SSE, the in-page server and
`FakeHub`) carries signals. With more servers, the Node server sends a signal on its bus when
the target is not on that server (the `signal` bus message, ADR 0033). The server of the sender
makes all the checks of the table. The server of the target gives the frame only to a session of
version 2 in the room. The Rails gem, the Django server and the other adapters speak version 1
only, so a client there gets version 1 and a call reports that calls are not available.

## Notifications

A notification is a JSON:API resource of the type `notification` (ADR 0009). The server sends
it on the store feed of the per-user room of the user. `userRoom(id)` gives the name of that
room: `user:<id>`. The client joins it as any other room.

A notification has these fields. `parseMessage` checks them on each `notification` resource in
a document.

| Field                       | Value                                     |
| --------------------------- | ----------------------------------------- |
| `attributes.verb`           | A non-empty string, as `commented`.       |
| `attributes.createdAt`      | An ISO 8601 date-time.                    |
| `attributes.readAt`         | An ISO 8601 date-time, or null.           |
| `attributes.seenAt`         | An ISO 8601 date-time, or null.           |
| `attributes.archivedAt`     | An ISO 8601 date-time, or null. Optional. |
| `relationships.actor.data`  | The resource identifier of the actor.     |
| `relationships.target.data` | The resource identifier of the target.    |

```json
{
  "type": "feed",
  "room": "user:u1",
  "cursor": "c9",
  "ops": [
    {
      "op": "upsert",
      "document": {
        "data": {
          "type": "notification",
          "id": "n1",
          "attributes": {
            "verb": "commented",
            "createdAt": "2026-12-03T10:00:00.000Z",
            "readAt": null,
            "seenAt": null,
            "archivedAt": null
          },
          "relationships": {
            "actor": { "data": { "type": "user", "id": "u2" } },
            "target": { "data": { "type": "note", "id": "note-7" } }
          }
        }
      }
    }
  ]
}
```

The client marks a notification as read with a `write` of an `upsert` that sets `readAt`.
That write uses the optimistic ledger and the offline queue, as every write does.

In a client `write` to a per-user room, a notification can be partial: `type`, `id`, and only
the times that change. `parseMessage` checks each field that is there, and does not require the
others. The server sets a time only when the stored time is null, and it acks with the full
stored notification. A feed from the server always has the full resource.

```json
{
  "type": "write",
  "id": "w8",
  "room": "user:u1",
  "op": {
    "op": "upsert",
    "document": {
      "data": {
        "type": "notification",
        "id": "n1",
        "attributes": { "readAt": "2026-12-03T11:00:00.000Z" }
      }
    }
  }
}
```

## Conformance

`conformanceCases()` of `@dovetail-ts/conformance` lists the cases. Each case is a list of
steps on one or two client connections: send a message, send text that is not valid, or expect
the next message. Milestone M5 runs the cases against the Node server and the Rails gem. The
list grows with each milestone.

`signalCases()` lists the cases of version 2: the signal frame and `welcome.iceServers`. Only a
server that carries signals runs them. A step can name the session of a client as
`{{session:a}}` or `{{session:b}}`: the runner puts the session of the `welcome` of that client
in its place.

## Server rules

ADR 0012 gives these rules for each server. They do not change the messages.

- The server handles the messages of one connection one at a time, in order.
- A join gets its `ack`, with the cursor of the room. When the join has `since`, the feed
  after that cursor comes after the `ack`. The server sends no presence state at a join.
- After the `ack` of a join with no `since`, or with `reset: true`, a server can send `feed`
  messages with the state of the room now (its snapshot providers, ADR 0034). The ops are
  upserts, and the cursor is the cursor of the `ack`. This is an addition to version 1: a client
  applies them as each other feed.
- A relay (`doc-update`, `awareness`, the feed of a write) does not go back to its sender.
  The sender of a write gets the `ack`, with the cursor after the write.
- After a `leave`, a disconnect or an awareness timeout, the other members get `awareness`
  with `state: null`, when that client sent an awareness state.
- The server can store doc updates and not read them. It then answers `doc-sync` step 1 with
  one step 2 for each stored update, in order. With no stored update, it sends one step 2 with
  an empty `update` (`""`). A client skips an empty update. A server can also send one merged
  update.
- A step 2 from a client is an update: the server stores it and relays it as a `doc-update`.
- A server can check each update before it stores it. It answers an update that is not valid
  with an `error` of the code `invalid-message`, and does not store or relay it.
- A user can join only the own per-user room. A `write` of a notification upsert to that room
  changes only `readAt`, `seenAt` and `archivedAt`. It sets each of these times only when the
  stored value is null, so a write never clears a time or changes it again. A queued write with
  old values thus cannot undo a newer change. The `ack` has the stored notification.
- A notification goes only to a per-user room. A `write` to another room with a `notification`
  resource (in `data` or in `included`) gets a `reject` with the status 403.
- A `leave` of a room that the client did not join, or whose join the server refused, gets an
  `ack`.
- A message before `hello` gets an `error` with the code `invalid-message`.
- A server can limit the frames of a connection. A frame over the limit gets an `error` with the
  code `rate-limited` (with `ref` when the frame has an `id`), and the server drops it. The client
  sends a request with that `ref` again later. A `doc-update` or `doc-sync` over the limit closes
  the connection instead, so the reconnect syncs the doc again.
- A server can close a connection that sends no `hello` in a short time, that does not read its
  frames, or that does not answer a WebSocket ping.
- An `error` message never has the token or the text of a server exception.
