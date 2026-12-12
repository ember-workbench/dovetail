# The Dovetail wire protocol, version 1

This document is the spec of ADR 0001 and of the notification parts of ADR 0009.
`@dovetail-ts/protocol` implements it. Each server (the Node server, the Rails gem and the Django
app) must pass `@dovetail-ts/conformance`. A change to this protocol needs a new protocol version
and a new conformance case. An optional field that an old receiver can ignore is not a change of
version (ADR 0024), but it needs a conformance case too.

## Frames

Each message is one JSON object, sent as one text frame. Each message has a `type`. A
transport (WebSocket, SSE, ActionCable or the fake transport of the tests) moves frames and does
not change them.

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

```json
{ "type": "hello", "versions": [1], "token": "…", "client": { "name": "dovetail", "version": "1.0.0" } }
{ "type": "welcome", "version": 1, "session": "s-81f2", "user": { "id": "u1" } }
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
the next message. Milestone M5 runs the cases against the Node server and the Rails gem, and M13
adds the Django app (ADR 0032). The list grows with each milestone.

## Server rules

ADR 0012 gives these rules for each server. They do not change the messages.

- The server handles the messages of one connection one at a time, in order.
- A join gets its `ack`, with the cursor of the room. When the join has `since`, the feed
  after that cursor comes after the `ack`. The server sends no presence state at a join.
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
