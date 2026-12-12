# Step 1: the server

The server of the notes app is a Node process. It serves the Dovetail routes (the WebSocket
endpoint and the notification endpoints) and a small API that gives the notes.

The tutorial uses the Node server. A Rails or Django server speaks the same protocol, so the
client steps do not change. For those servers, read [Rails](../servers/rails.md) or
[Django](../servers/django.md).

## Install the server packages

In a new folder for the server:

```bash
pnpm add @dovetail-ts/server @dovetail-ts/protocol hono @hono/node-server ws
```

## Write the server

The server keeps the notes in memory. A real app keeps them in its database.

```ts
// server.ts
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { WebSocketServer } from 'ws'
import { createDovetailServer, dovetailRoutes } from '@dovetail-ts/server'
import type { Resource } from '@dovetail-ts/protocol'

interface User {
  id: string
  name: string
}

/** This tutorial has a fixed token for each user. A real app keeps a digest of each token. */
const USERS = new Map<string, User>([
  ['ana-token', { id: 'ana', name: 'Ana' }],
  ['ben-token', { id: 'ben', name: 'Ben' }],
])

const notes = new Map<string, Resource>()

const server = createDovetailServer<User>({
  authenticate: token => (token ? (USERS.get(token) ?? null) : null),
  authorize: (user, room) => user !== null && (room === 'notes' || room.startsWith('note:')),
  handleWrite: ({ user, op }) => {
    if (op.op === 'delete') {
      notes.delete(op.ref.id)
      return { ok: true }
    }
    const data = op.document.data
    if (!data || Array.isArray(data)) {
      return { ok: false, status: 422, errors: [{ title: 'Write one record at a time' }] }
    }
    if (data.type !== 'note') {
      return { ok: false, status: 422, errors: [{ title: 'Unknown type' }] }
    }
    if (data.attributes?.['title'] === '') {
      return {
        ok: false,
        status: 422,
        errors: [{ title: 'Invalid', detail: 'The title is empty' }],
      }
    }
    const note = { ...data, attributes: { ...data.attributes, editedBy: user?.id ?? null } }
    notes.set(note.id, note)
    return { ok: true, document: { data: note } }
  },
})

const app = new Hono()
  .route('/dovetail', dovetailRoutes(server))
  .get('/api/notes', c => c.json({ data: [...notes.values()] }))

serve({
  fetch: app.fetch,
  port: 3000,
  websocket: {
    server: new WebSocketServer({ noServer: true, maxPayload: server.limits.maxMessageBytes }),
  },
})
```

## What each hook does

- `authenticate` gets the token of the `hello` message. It gives the user, or `null` to refuse
  the connection. The client gets the token from its `getToken()` hook. The server refuses a
  missing or blank token before it calls the hook. A real app compares token digests: read
  [Auth hooks](../features/auth-hooks.md).
- `authorize` decides each join and each write. A user can always join the own per-user room
  `user:<id>`, whatever this hook answers.
- `handleWrite` applies a write. An answer with `ok: true` acks the write. The server then feeds
  the `document` (or the op, when there is no document) to the other members of the room. An
  answer with `ok: false` rejects the write with a 4xx status and JSON:API errors.

The writer gets the acked document, so the optimistic change of the client rebases on it.

## The routes

`dovetailRoutes(server)` gives a Hono app. Under `/dovetail`, the server has:

- `GET /dovetail/ws`: the WebSocket endpoint.
- `GET /dovetail/sse` and `POST /dovetail/sse`: the SSE endpoint. Each POST has the connection
  id in the `Dovetail-Connection` header, and the same `Authorization` header as the stream.
- `GET /dovetail/notifications` and `POST /dovetail/notifications/read-all`: the notification
  pages and "mark all as read".

When you need only the Dovetail routes, `listen(server, { port: 3000, path: '/dovetail' })` does
the same `serve` call for you.

## Serve the app and the server from one origin

Dovetail sets no CORS headers. Serve the Ember app and the server from one origin, or put a proxy
in front of the server. In development, the proxy of the Vite dev server does it:

```js
// vite.config.mjs, in the Ember app
export default defineConfig({
  server: {
    proxy: {
      '/api': 'http://localhost:3000',
      '/dovetail': { target: 'http://localhost:3000', ws: true },
    },
  },
  // …
})
```

Start the server with a TypeScript runner, for example `pnpm dlx tsx server.ts`. Next:
[the client](client.md).
