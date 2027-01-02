# Auth hooks

Dovetail has no auth logic of its own. The host app gives three hooks: one on the client and two
on the server.

| Hook                            | Side   | When it runs                                        |
| ------------------------------- | ------ | --------------------------------------------------- |
| `getToken()`                    | Client | Before each connection attempt.                     |
| `authenticate(token)`           | Server | At each `hello`: it gives the user of the token.    |
| `authorize(user, room, action)` | Server | At each join (`'join'`) and each write (`'write'`). |

## The client: getToken

```ts
await dovetail.configure({
  transport: () => new WebSocketTransport({ url: 'wss://example.com/dovetail/ws' }),
  getToken: () => session.token,
  user: { id: 'u1', name: 'Ana Lima', color: '#1d4ed8' },
})
```

- The connection calls `getToken()` before each attempt, and sends the token in the `hello`.
  The hook can return a promise.
- `getToken` is necessary when the server has an `authenticate` hook. The server refuses a
  missing or blank token with `unauthorized` before it calls `authenticate`, unless the host sets
  `allowAnonymous` on the server.
- An `unauthorized` error means that the token expired. The connection closes, and the next
  attempt gets a new token.
- The notification inbox has its own `getToken`: read [Notifications](notifications.md).

## The server: authenticate and authorize

On the Node server:

```ts
import { createHash, timingSafeEqual } from 'node:crypto'
import { createDovetailServer } from '@dovetail-ts/server'

/** The token is "<user id>.<secret>". The table keeps only the SHA-256 digest of the secret. */
async function authenticate(token: string | undefined) {
  const dot = token?.indexOf('.') ?? -1
  if (!token || dot < 1 || dot === token.length - 1) return null // Never query with a blank token.
  const user = await users.find(token.slice(0, dot))
  if (!user?.tokenDigest) return null
  const digest = createHash('sha256')
    .update(token.slice(dot + 1))
    .digest()
  const stored = Buffer.from(user.tokenDigest, 'hex')
  return stored.length === digest.length && timingSafeEqual(stored, digest) ? user : null
}

const server = createDovetailServer({
  authenticate,
  authorize: async (user, room, action) => (await canAccess(user, room, action)) === true,
})
```

On Rails:

```ruby
Dovetail::Rails.configure do |config|
  # The token is "<user id>.<secret>". The table keeps only the SHA-256 digest of the secret.
  config.authenticate = lambda do |token|
    id, secret = token.to_s.split(".", 2)
    next nil if id.blank? || secret.blank?

    user = User.find_by(id: id)
    digest = Digest::SHA256.hexdigest(secret)
    user if user&.dovetail_token_digest &&
            ActiveSupport::SecurityUtils.secure_compare(user.dovetail_token_digest, digest)
  end
  config.authorize = ->(user, room, action) { user.can?(action, room) }
end
```

- `authenticate` gives the user (an object with an `id`), or null to refuse the `hello`. Without
  the hook, each user is null.
- Set `allowAnonymous: true` (Ruby: `allow_anonymous: true`) to give a missing or blank token to
  the hook as `undefined` (Ruby: `nil`). Never give a blank token to a database query:
  `User.find_by(dovetail_token: nil)` finds the first user with no token.
- Keep a digest of each token, not the token, and compare it in constant time
  (`timingSafeEqual` of `node:crypto`, Ruby `ActiveSupport::SecurityUtils.secure_compare`).
- `authorize` gives true or false. Only `true` allows: `undefined` or another value refuses. A
  refusal is an `error` with the code `forbidden`. Without the hook, each join and each write is
  allowed, and a server with `authenticate` warns at the start (`onWarning`, Ruby `on_warning`).
- The server calls `authorize` with `write` for each write, each `doc-update` and each `doc-sync`
  step 2.
- The names in presence and comments are client data. When the session has a user, the server
  sets `state.user.id` of each awareness state to the id of that user. With no `authenticate`,
  the server relays the state as it is.
- `authorizeAwareness(user, room, state)` (Ruby `authorize_awareness`) gives the state to relay,
  or false to refuse it. With this hook, the server does not set `state.user.id`: set it in the
  hook.
- A user can join only the own per-user room (`user:<id>`), whatever `authorize` answers.
- A module can protect its own rooms with a room guard: `server.guard(rule)`. The server asks
  the guards before `authorize`, and the first guard that answers true or false decides. A guard
  that gives no answer leaves the decision to the next guard, and then to `authorize`.
  [Support chat](support.md) uses a guard, so only an agent joins its rooms.
- An exception in a hook goes to `onError`. The client gets an `internal` error with no detail,
  and never the token or the text of the exception.

## When a user loses a right

The server asks `authorize` with `join` only at the join. After that, the session gets each change
of the room. When your app takes the right away, call `reauthorize` on the Node server:

```ts
import { auditRoom, commentRoom, lockRoom } from '@dovetail-ts/protocol'

await roles.remove(userId, noteId)
await server.reauthorize({ user: userId }) // Each room of this user.

await notes.moveToTrash(noteId)
// Each user in these rooms. A module has a room of its own for the record.
const note = { type: 'note', id: noteId }
for (const room of [`note:${noteId}`, commentRoom(note), lockRoom(note), auditRoom(note)])
  await server.reauthorize({ room })
```

- The server asks `authorize` again for each session of the target, and removes the sessions with
  no right. The connection and its other rooms stay. Give `room` and `user` to check one user in
  one room.
- Call it after the change is stored. `authorize` must read the rights of now. The `user` is the
  object that `authenticate` gave at the `hello`, so do not read a role from it. The same rule
  applies to `isAgent` of [Support chat](support.md).
- When `authorize` throws, the server removes the session too. The client joins again after a
  backoff.
- With a `bus`, each server checks its own sessions. The method gives the number of sessions that
  this server removed, and it rejects when the bus fails. It does not wait for the other servers:
  they remove their sessions a short time later.
- It does not remove the content that the client has already.

On the client, a removal and a refused edit give a signal:

- `liveDoc.refusal` (Ember) and `docSession.refusal` have the error, with a `code`. `synced` is
  false. Show a message, and do not let the user type more.
- The session keeps the refused edits on the device, and sends them again after the next join or
  the next edit. A user that gets the right back does not lose them.
- An edit that the server refused with `invalid-message` or `too-large` is not kept, and `refusal`
  stays. Make a new session, for example with a reload, to show the document of the server.
- `connection.onRefusal(room, listener)` tells you about a room with no document.

## Write rules

`authorize` decides if a user can write to a room. `handleWrite` decides if the write itself is
valid: it can reject it with a 4xx status and JSON:API errors. Read
[Node server](../servers/node-server.md).

Read [Security](../servers/security.md) for the trust model and a production checklist.
