# Security

This page gives the trust model of Dovetail. The Node server, the Rails gem and the Django app
have the same rules. Read it before you go to production.

## The trust model

The server trusts only its own hooks. Each frame of a client is untrusted data. `parseMessage`
(Ruby `Dovetail::Protocol.parse`, Python `dovetail_sync.protocol.parse`) checks each frame before
the server uses it. Your hooks decide
who the user is, what the user can do, and which data is valid.

## The token

- The client sends a token in the `hello` (`getToken()`). `authenticate(token)` gives the user,
  or null to refuse the connection.
- The server refuses a missing or blank token before it calls `authenticate`. Set
  `allowAnonymous` (Ruby `allow_anonymous`, Django `ALLOW_ANONYMOUS`) only when anonymous users
  are permitted. Then the hook gets `undefined` (Ruby `nil`, Python `None`).
- Keep a digest of each token, not the token. Compare the digest in constant time
  (`timingSafeEqual`, Ruby `ActiveSupport::SecurityUtils.secure_compare`, Python
  `hmac.compare_digest`).
- Never give a blank token to a database query. `User.find_by(dovetail_token: nil)` finds the
  first user with no token. Keep the blank check in the hook too.
- An `error` message never has the token or the text of a server exception.

Read [Auth hooks](../features/auth-hooks.md) for the code.

## Join and write

- `authorize(user, room, action)` decides each join (`'join'`) and each write (`'write'`).
- Only `true` allows. `undefined`, a promise of `undefined` or another value refuses.
- A doc edit needs the `write` right. The server calls `authorize` with `'write'` for each
  `doc-update` and each `doc-sync` step 2. A user with only the join right can read a document and
  show presence, but cannot change the document.
- A server with `authenticate` and no `authorize` allows each action. It sends a warning at the
  start (`onWarning`, Ruby `on_warning`).
- `authorize` decides who can write. `handleWrite` decides if the write is valid. Check each
  field of a write there, and reject a bad write with a 4xx status.
- The server calls `authorize` for each update, so keep the hook fast.

## The per-user room and notifications

- A user can join only the own per-user room (`user:<id>`), whatever `authorize` answers.
- A notification goes only to a per-user room. The server rejects (403) a write to another room
  that has a `notification` resource, and `publish` throws for it.
- The inbox reads only the feed of the per-user room, so a peer in a shared room cannot make a
  notification.
- A client write to the per-user room changes only `readAt`, `seenAt` and `archivedAt`, and only
  when the stored time is null.

## Presence and comments are client data

- The name, the color and the avatar URL of a presence state come from the client. They are not
  a verified identity.
- When the session has a user, the server sets `state.user.id` to the id of that user. Only the
  id is from the server.
- `authorizeAwareness(user, room, state)` (Ruby `authorize_awareness`) gives the state to relay,
  or false to refuse it. Use it to set the name from your own data.
- The components show a name only as text. They use a color only when it is a hex color, and an
  avatar only when its URL is `https:`.
- The author of a Tiptap comment is in the CRDT document, so it is client data too. Check the
  thread data on the server when the author must be true.

## Doc updates

- The server stores the bytes of a doc update and does not read them.
- `validateUpdate(update, context)` (Ruby `validate_update`) gets the bytes of each update before
  the server stores and relays it. False or an exception refuses it. Read
  [Node server](node-server.md) for a Yjs example.

## Limits

- Each limit has a safe default. The [Node server](node-server.md#limits) page has the table.
- `MemoryDocPersistence({ maxDocBytes })` limits the size of a document (16 MiB of base64).
- Give your `ws` server `maxPayload`, so it does not read a large frame into memory.
- The Ruby gems have no socket limits. ActionCable and the Rack server own the sockets, so set
  the limits there, or in a proxy.
- The Python packages have no limits on connections or on the frame rate. The ASGI server owns
  the sockets, so set the limits there, or in a proxy.

## Rails

- `broadcasts_dovetail` needs `attributes:` (an allowlist) or `document:`. A column that is not in
  the allowlist never goes to the feed.
- The channel replaces the token of a `hello` frame with `[FILTERED]` in the ActionCable log.

## Django

- `@broadcasts` needs `attributes=` (an allowlist) or `document=`. A field that is not in the
  allowlist never goes to the feed.
- The notification views read a bearer token, so they have no CSRF check. Never put the Dovetail
  token in a cookie.
- Put `AllowedHostsOriginValidator` around the routes of the consumer. It refuses a WebSocket from
  another origin.
- python-socketio allows only the same origin by default. Keep that default of
  `cors_allowed_origins`.

## A production checklist

1. Give `authenticate`. Keep token digests, and compare them in constant time.
2. Give `authorize`. Make it return `true` only for a permitted user, room and action.
3. Check each write in `handleWrite`. Skip a resend with the write `id`.
4. Give `validateUpdate` for each CRDT engine that you use.
5. Give `authorizeAwareness` when the name of a user must come from your data.
6. Replace the memory stores (`MemoryDocPersistence`, `MemoryNotificationStore`, Ruby
   `MemoryFeedLog`, Python `dovetail_sync.stores`). They are for development and tests only.
7. Keep the default limits, or make them smaller. On Rails, set the socket limits in ActionCable
   or in a proxy. On Django, set them in the ASGI server or in a proxy.
8. Give your `ws` server `maxPayload: server.limits.maxMessageBytes`.
9. Serve the app and the server from one origin. The routes set no CORS headers.
10. Use `wss:` and `https:` URLs only. The token goes in each `hello` and each SSE request.
11. On Rails, give `attributes:` to each `broadcasts_dovetail`, with only the columns that each
    member of the room can see. On Django, give `attributes=` to each `@broadcasts`.
12. Send `onError` and `onWarning` (Ruby `on_error`, `on_warning`, Django `ON_ERROR`,
    `ON_WARNING`) to your logs.
