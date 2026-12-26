---
'@dovetail-ts/core': patch
---

Fixes in the client core:

- A connection whose server sends no welcome reconnects after `ackTimeout`. It stayed in
  `connecting`.
- A write that the queue cannot store (for example, with a full disk) rolls back. The change stayed
  in the store, and never went to the server.
- `DocSession` sends an offline edit that its storage could not keep. It said `synced`, but the
  server did not have the edit.
- `DocSession` does not join the room when `destroy()` comes during `start()`.
- A new tab takes the answers that come while it reads the queue. Its change stayed pending.
- After two resets of a room, the answer of an older `reload` does not replace the answer of a newer
  one.
- After two resets of a room, each feed op goes to the store, also when one `reload` fails.
- An exception of an `onChange` listener of the sync client goes to `console.error`. It stopped the
  sends. An exception of a late `onJoin` listener goes to `onError`.
- When a transport cannot send, the request fails with a `NetworkError`, so the client tries again.
