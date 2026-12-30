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
  `DocSession.onRefusalChange(listener)`. A session with a refused update is not `synced`, and it
  keeps the update and sends it again later. Until now, it cleared the update with no word. A
  session with more than 200 stored updates now sends them in groups, below the frame limit.
- `@dovetail-ts/ember`: `LiveDoc.refusal` is tracked.
- `@dovetail-ts/conformance`: the case `doc-update-read-only` needs the `room` and the `doc` in the
  error. The `dovetail` gem and `dovetail-sync` send them.
