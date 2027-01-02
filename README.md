# Dovetail

Real-time and offline sync for Ember. Dovetail is a tool of
[Ember Workbench](https://ember-workbench.dev/).

- The server pushes JSON:API documents into the WarpDrive store.
- Local writes are optimistic. A write that the server rejects rolls back.
- An IndexedDB queue keeps the writes while the client is offline, and sends them when it is
  online again. One leader tab sends the queue.
- Tiptap documents co-edit through a pluggable CRDT engine: Yjs, Loro or Automerge.
- Presence and status components (avatars, live cursors, typing, the connection badge) use
  [Joinery](https://ember-workbench.dev/ember-joinery/).
- One notification stream feeds toasts, an inbox and activity feeds.
- WebRTC calls of up to 4 people (`@dovetail-ts/call`) send their signals on
  the Dovetail connection. Only the Node server carries signals now.
- A Node server, a Rails gem, a Django package and a FastAPI package speak one wire protocol
  and pass one conformance suite.

A dovetail joint holds two boards together. Each board keeps its own shape.

## Links

- [Marketing page and live demo](https://ember-workbench.dev/dovetail/) (the demo alone:
  [demo](https://ember-workbench.dev/dovetail/demo/#/demo))
- [Guide](https://ember-workbench.dev/dovetail/guide/): a tutorial, one page for each feature, the
  servers and the tests
- [Stories](https://ember-workbench.dev/dovetail/stories/): each component in each state, in Jig
- [Ember Workbench](https://ember-workbench.dev/)
- [llms.txt](https://ember-workbench.dev/dovetail/llms.txt): the rules for an agent that writes code
  with Dovetail

## Install

Dovetail needs ember-source 6.12 or later. Install the core, the store sink, the Ember add-on and
a transport:

```bash
pnpm add @dovetail-ts/core @dovetail-ts/warp-drive @dovetail-ts/ember @dovetail-ts/transport-ws
```

`@dovetail-ts/ember` has the editor, so it has these peer dependencies:

```bash
pnpm add yjs @tiptap/core @tiptap/pm @tiptap/starter-kit @tiptap/y-tiptap \
  @tiptap/extension-collaboration @tiptap/extension-collaboration-caret
```

Then install a server: `pnpm add @dovetail-ts/server` for Node, `bundle add dovetail-rails` for
Rails, `pip install dovetail-django` for Django, or `pip install dovetail-fastapi` for FastAPI.
Read the
[installation page](https://ember-workbench.dev/dovetail/guide/getting-started/installation.md).

## A minimal example

The Node server:

```ts
import { createDovetailServer, listen } from '@dovetail-ts/server'

const server = createDovetailServer({
  authenticate, // Your token check. Read the Auth hooks page of the guide.
  authorize: async (user, room, action) => (await canAccess(user, room, action)) === true,
  handleWrite: async ({ id, user, op }) => {
    const document = await save(id, user, op) // Check the write, and skip a resend of `id`.
    return document
      ? { ok: true, document }
      : { ok: false, status: 422, errors: [{ title: 'Invalid' }] }
  },
})
await listen(server, { port: 3000, path: '/dovetail' })
```

The Ember app, in the application route:

```ts
import { WebSocketTransport } from '@dovetail-ts/transport-ws'
import { storeSink } from '@dovetail-ts/warp-drive'

await this.dovetail.configure({
  transport: () => new WebSocketTransport({ url: 'wss://example.com/dovetail/ws' }),
  getToken: () => this.session.token,
  user: { id: 'u1', name: 'Ana Lima', color: '#1d4ed8' },
  sink: storeSink(this.store),
})
```

A template:

```gts
import { Editor } from '@dovetail-ts/ember/editor'

<template>
  <Editor @room='note:1' @label='Note' as |editor|>
    <Dovetail::AvatarStack @presence={{editor.presence}} />
  </Editor>
  <Dovetail::ConnectionBadge />
  <Dovetail::SyncStatus />
</template>
```

## The packages

| Package                           | Contents                                                                          |
| --------------------------------- | --------------------------------------------------------------------------------- |
| `@dovetail-ts/protocol`           | The wire messages, the version negotiation and `parseMessage`. No dependency.     |
| `@dovetail-ts/core`               | `Connection`, rooms, the optimistic ledger, the offline queue and presence.       |
| `@dovetail-ts/warp-drive`         | The store feed for WarpDrive: upsert of JSON:API documents, rebase and rollback.  |
| `@dovetail-ts/ember`              | The `dovetail` service, the editor and the presence and status components.        |
| `@dovetail-ts/notifications`      | The notification stream, the inbox, activity feeds and the toast bridge.          |
| `@dovetail-ts/tiptap`             | Collaboration, cursors, per-user undo, history and comments for Tiptap 3.         |
| `@dovetail-ts/call`               | WebRTC mesh calls of up to 4 people, with no UI.                                  |
| `@dovetail-ts/crdt`               | The `DocEngine` and `DocStorage` interfaces.                                      |
| `@dovetail-ts/crdt-yjs`           | The Yjs engine. This is the reference engine.                                     |
| `@dovetail-ts/crdt-loro`          | The Loro engine.                                                                  |
| `@dovetail-ts/crdt-automerge`     | The Automerge engine.                                                             |
| `@dovetail-ts/transport-ws`       | The WebSocket transport.                                                          |
| `@dovetail-ts/transport-sse`      | The SSE transport.                                                                |
| `@dovetail-ts/transport-socketio` | The Socket.IO transport.                                                          |
| `@dovetail-ts/transport-cable`    | The Rails ActionCable transport.                                                  |
| `@dovetail-ts/hocuspocus`         | The Hocuspocus adapter: doc sync and presence. Yjs only.                          |
| `@dovetail-ts/liveblocks`         | The Liveblocks adapter: doc sync, presence and the store feed.                    |
| `@dovetail-ts/partykit`           | The PartyKit and PartyServer adapter: doc sync, presence and the store feed.      |
| `@dovetail-ts/supabase`           | The Supabase Realtime adapter: the store feed and presence.                       |
| `@dovetail-ts/neon`               | Not on npm yet. The Neon Realtime store feed.                                     |
| `@dovetail-ts/server`             | The Node server: rooms, relay, presence, the store feed and the auth hooks.       |
| `@dovetail-ts/conformance`        | The protocol conformance suite. It runs against any Dovetail server URL.          |
| `@dovetail-ts/integrations`       | Switchyard, Millwork, Benchdog and Lattice bindings (subpath exports).            |
| `@dovetail-ts/inspector`          | A Switchyard inspector panel for the connection, the queue and the rooms.         |
| `@dovetail-ts/test-support`       | Harnesses, a fake transport, a fake clock, a fake IndexedDB and a network switch. |
| `@dovetail-ts/skills`             | Installs the Dovetail agent skills into the `.claude/` directory of a repo.       |
| `@dovetail-ts/cli`                | Copies the components and transports into your app (`npx @dovetail-ts/cli add`).  |

## The gems

| Gem              | Contents                                                                                              |
| ---------------- | ----------------------------------------------------------------------------------------------------- |
| `dovetail`       | The protocol, rooms, the store feed, the doc relay and notifications for Rack.                        |
| `dovetail-rails` | An ActionCable channel, WebSocket and SSE endpoints, model broadcasts, notifications and a generator. |

## The Python packages

| Package            | Contents                                                                                       |
| ------------------ | ---------------------------------------------------------------------------------------------- |
| `dovetail-sync`    | The protocol, rooms, the store feed, the doc relay and notifications, as one ASGI app.         |
| `dovetail-django`  | The ASGI app for a Django project, settings for the hooks, model decorators and shared stores. |
| `dovetail-fastapi` | The middleware for a FastAPI or Starlette app.                                                 |

## Security

Dovetail has no auth logic of its own. Your server hooks decide who the user is
(`authenticate`), what the user can do (`authorize`) and which writes are valid (`handleWrite`,
`validateUpdate`). Presence names are client data. The memory stores are for development and tests
only. Read the [security page](https://ember-workbench.dev/dovetail/guide/servers/security.md) of the
guide and its production checklist before you go to production.

## Contribute

The plan is in [docs/plan.md](docs/plan.md), and the decisions are in [docs/adr/](docs/adr/). The
wire protocol is in [docs/protocol.md](docs/protocol.md). [AGENTS.md](AGENTS.md) gives the rules
and the gate:

```bash
volta run --node 24.11.1 pnpm install
volta run --node 24.11.1 pnpm gate
```

### Skillsaw setup

Run these steps from the repository root.

1. Install the development dependencies from [pnpm-lock.yaml](pnpm-lock.yaml).

   ```sh
   volta run --node 24.11.1 pnpm install --frozen-lockfile
   ```

2. Copy the Skillsaw skills and rules into the checkout.

   ```sh
   volta run --node 24.11.1 pnpm exec skillsaw install
   ```

3. Format the [agent instructions](AGENTS.md) that Skillsaw updates.

   ```sh
   volta run --node 24.11.1 pnpm exec prettier --write AGENTS.md
   ```

4. Check that Skillsaw reads the [project configuration](.skillsaw/config.json).

   ```sh
   volta run --node 24.11.1 pnpm exec skillsaw livery show
   ```

Skillsaw shows the project name. Git ignores the local skills and rules.

## License

MIT. Read [LICENSE](LICENSE).
