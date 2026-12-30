# 0045: The end of the read access, and the refused doc updates

Status: accepted (2026-12-29). It adds to ADR 0007 (the auth hooks), ADR 0015 (the doc session)
and ADR 0027 (the bus).

## Context

A security review of a host app found two faults:

1. **A session keeps its read access.** The server asks `authorize(user, room, 'join')` only at
   the join. A user that loses a role, or whose record goes away, stays in the room until the
   connection ends. The session gets each feed, doc update and awareness state, and `doc-sync`
   step 1 gives it the document. The server asks for the write right at each write, so the
   writes stop. The host has no method to end the read access.
2. **A refused edit goes away with no word.** The error of a refused `doc-update` has no `ref`,
   because a `doc-update` has no id. The `DocSession` did not see it. At the next `pong`, the
   session cleared its stored updates and said `synced`, but the server did not have the edit.

## Decisions

### The host says when the rights change

- `server.reauthorize({ room, user })` asks again for the `join` right of the sessions in a room,
  of a user, or of a user in a room. One of the two is necessary. It asks the same rules as a
  join: the per-user rooms, the room guards, and the `authorize` hook.
- The server removes each session with no right from the room. The other members get the null
  awareness state, as at a `leave`. The connection and its other rooms stay.
- When the hook throws, the server cannot know that the right is still there. It removes the
  session with the code `internal`, and the client joins again after its backoff.
- The method does not wait for the frames in work. A slow hook thus does not delay the removal,
  and `handleWrite` can call it.
- A join whose hook is in work can have an answer from before the change. A join thus asks the
  hook again when a check started during the hook. A doc sync that waits for the store sends
  nothing after a removal.
- With a bus, the new bus message `reauthorize` asks each other server to check its own sessions.
  The method gives the count of its own removals. It rejects when the bus fails, because then
  the other servers did not get the check.

### An error can name a room and a document

The `error` message gets two optional fields. An old client ignores them, so the protocol version
does not change (ADR 0024).

| Fields           | Meaning                                                            |
| ---------------- | ------------------------------------------------------------------ |
| `room` and `doc` | The server refused a `doc-update` or a `doc-sync` of the document. |
| `room`, no `doc` | The server removed the session from the room.                      |

The error of a refused awareness state has no `room`, so a client cannot read it as a removal.
The Node, Ruby and Python servers send `room` and `doc`, and a conformance case checks them.

### The client keeps the refused updates and tells the app

- `Connection.onRefusal(room, listener)` runs when the server refuses a join, and when it removes
  the client. After `forbidden`, the connection joins again only at the next `join()` or
  reconnect.
- `DocSession.refusal` is the first refusal, and `onRefusalChange` gives each change of it.
  `LiveDoc.refusal` is the tracked form for Ember.
- After a refusal, the session is not `synced` and does not clear its storage, also when the server
  accepts a later update. The later updates can depend on the refused one. The session sends all of
  them again after the next join or the next local update. When the server takes them, `refusal` is
  undefined.
- The server never takes an update that it refused with `invalid-message` or `too-large`. The
  session clears it from the storage as before, but now the app gets the `refusal`. The document of
  the page then has a change that the server never gets, so this session keeps the `refusal` and is
  not `synced` again. A new session (a reload) shows the document of the server.
- The session sends the first stored update alone and waits for a `pong`. When the server refuses
  it, the others wait. The others go in groups. All the sessions of a connection together send 100
  stored updates in one second at most. A longer list went over `maxMessagesPerSecond` (200)
  before, and the server closed the connection at each join.
- Each join has a number. A round of an earlier join stops, and no round clears the storage before
  each stored update of the current join went out.
- When a ping gets no answer in time and the connection stays open, the session tries again after 5
  seconds. It sends step 1 again when the server did not answer it. It does not send the stored
  updates again when all of them went out.
- When the storage of the device cannot load, the session sends the updates that are in memory, and
  tries the storage again after 5 seconds. Until then it is not `synced`.
- The session saves a snapshot in the `DocCache` only when it is synced, which changes ADR 0030. A
  snapshot with an update that the server does not have would show it after a reload as if the
  server has it.

## Alternatives

- **A check at each send.** The server calls `authorize` for each feed, update and awareness
  state, for each member. A room of 50 people then makes 50 calls for each key press.
- **A check on a timer.** It needs no call of the host, but the access continues until the next
  check, and an idle server makes calls all the time. A host that wants it can call
  `reauthorize` on its own timer.
- **Close the connection.** The reconnect does each join again, so an old client works too. But it
  stops all the rooms of the user, and it does not end an access in one room only.
- **A new message type, or a new error code.** Each one needs a new protocol version, and an old
  client closes the connection when it gets one.
- **An id on each `doc-update`, with an ack.** It names the exact update. It changes the protocol,
  and it adds one message for each key press.
- **Clear the refused updates, and give only the signal.** An editor that was offline for a day
  would lose the work when a role is wrong for a minute.

## Consequences

- The host must call `reauthorize` after it stores each change that takes a right away. With no
  call, the access continues as before.
- A session keeps its access until its `authorize` hook answers. A hook that never answers keeps
  the access. `reauthorize` waits for the hooks of its own server only. Another server removes its
  sessions a short time later, so a `publish` just after the call can still reach them.
- `room` is one exact name. A module has its own room for a record (`comments:`, `lock:` and
  `audit:`), so the host checks each of these rooms, or the user.
- `authorize` gets the user object that `authenticate` gave at the `hello`. The hook must read the
  rights of now, and not a role that this object keeps.
- Content that a client has already stays on the device: the document in memory, the records in
  the store and the snapshot of a `DocCache`. The host must remove them.
- An old client does not know that it left the room. It gets nothing more of it, and each message
  that it sends gets `not-joined`. Its write queue tries again until the reconnect.
- A bus can lose a message, for example while a Postgres LISTEN connects again. The sessions of
  that server then keep the access until the next check.
- An older server sends a `reauthorize` of the bus to `onError` and does no check. Update all the
  servers before you depend on it.
- The Ruby and Python servers have no `reauthorize` yet. They have the first fault.
- A frame that `parseMessage` refuses (`too-large` for the frame) has no `room` and no `doc`, so
  the session does not see that refusal.
- Refused updates stay on the device until the server takes them. A host that wants to drop them
  calls `clear(room, doc)` of its `DocStorage`.

## Confirmation

`packages/server/tests/reauthorize.test.ts`, the refusal tests of
`packages/core/tests/doc-session.test.ts` and `connection.test.ts`, and the conformance case
`doc-update-read-only`.
