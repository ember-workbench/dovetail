---
'@dovetail-ts/protocol': minor
'@dovetail-ts/server': minor
'@dovetail-ts/core': minor
'@dovetail-ts/ember': minor
'@dovetail-ts/conformance': minor
---

End the read access of a session, and keep the refused doc updates (ADR 0045).

- `@dovetail-ts/server`: `server.reauthorize({ room, user })` asks again for the `join` right of
  the sessions in a room or of a user, and removes the sessions with no right. Call it when your app
  takes a right away. Until now, a session kept its read access until the connection ended.
- `@dovetail-ts/protocol`: an `error` can have a `room` (the server removed the session from it), or
  a `room` and a `doc` (the server refused a message for that document).
- `@dovetail-ts/core`: `Connection.onRefusal(room, listener)`, `DocSession.refusal` and
  `DocSession.onRefusalChange(listener)`. A session with a refused update is not `synced`. Until
  now, it cleared the update with no word. After `forbidden`, it keeps the update and sends it again
  after the next join or the next local update. After `invalid-message` or `too-large`, it clears
  the update, and the `refusal` stays until a new session starts.
- `@dovetail-ts/core`: a session sends its first stored update alone, and then 100 updates each
  second at most for each connection. A long list went over the frame limit of the server before.
- `@dovetail-ts/core`: a session saves its snapshot in the `DocCache` only while it is synced. Until
  now, `destroy()` saved one each time. The updates that the server does not have wait in the
  `DocStorage`.
- `@dovetail-ts/ember`: `LiveDoc.refusal` is tracked.
- `@dovetail-ts/conformance`: the case `doc-update-read-only` needs the `room` and the `doc` in the
  error. The `dovetail` gem and `dovetail-sync` send them.
