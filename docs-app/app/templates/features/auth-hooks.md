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

On Django, give the dotted paths of the hooks in the `DOVETAIL` setting:

```python
# myapp/dovetail.py, with "AUTHENTICATE": "myapp.dovetail.authenticate" in DOVETAIL
def authenticate(token):
    # The token is "<user id>.<secret>". The table keeps only the SHA-256 digest of the secret.
    user_id, _, secret = token.partition(".")
    if not user_id.isdigit() or not secret:
        return None
    user = User.objects.filter(pk=user_id).first()
    digest = hashlib.sha256(secret.encode()).hexdigest()
    if user and user.dovetail_token_digest and hmac.compare_digest(user.dovetail_token_digest, digest):
        return user
    return None


def authorize(user, room, action):
    return user.can(action, room) is True
```

- `authenticate` gives the user (an object with an `id`), or null to refuse the `hello`. Without
  the hook, each user is null.
- Set `allowAnonymous: true` (Ruby: `allow_anonymous: true`, Django: `"ALLOW_ANONYMOUS": True`)
  to give a missing or blank token to the hook as `undefined` (Ruby: `nil`, Python: `None`). Never give a blank token to a database query:
  `User.find_by(dovetail_token: nil)` finds the first user with no token.
- Keep a digest of each token, not the token, and compare it in constant time
  (`timingSafeEqual` of `node:crypto`, Ruby `ActiveSupport::SecurityUtils.secure_compare`,
  Python `hmac.compare_digest`).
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
- An exception in a hook goes to `onError`. The client gets an `internal` error with no detail,
  and never the token or the text of the exception.

## Write rules

`authorize` decides if a user can write to a room. `handleWrite` decides if the write itself is
valid: it can reject it with a 4xx status and JSON:API errors. Read
[Node server](../servers/node-server.md).

Read [Security](../servers/security.md) for the trust model and a production checklist.
