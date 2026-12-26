# Introduction

Dovetail is the Ember Workbench tool for real-time and offline sync.

## What Dovetail does

- **Live records.** The server pushes JSON:API documents and deletes into the WarpDrive store.
- **Optimistic writes.** A local change shows at once. An ack rebases the change on the server
  state. A reject rolls the change back and shows the error.
- **An offline queue.** Writes stay in IndexedDB while the client is offline. One leader tab
  sends them when the client is online again. A write that the server refuses goes to a
  dead-letter list.
- **Live co-edit.** Tiptap co-edits a CRDT document, with remote carets, per-user undo, versions
  and comment threads. The CRDT engine is pluggable: Yjs, Loro or Automerge.
- **Presence.** An avatar stack, live cursors, a typing indicator, a connection badge and a sync
  status.
- **Notifications.** One notification stream feeds toasts, an inbox and activity feeds.
- **Calls.** Audio and video calls of up to 4 people, with WebRTC. The Dovetail connection
  carries the signals. Only the Node server carries them now.

## The parts

| Part                         | What it is                                                               |
| ---------------------------- | ------------------------------------------------------------------------ |
| `@dovetail-ts/core`          | The connection, the optimistic ledger, the queue, docs, presence.        |
| `@dovetail-ts/warp-drive`    | The store sink: it puts the feed in a WarpDrive store.                   |
| `@dovetail-ts/ember`         | The `dovetail` service and the presence and status components.           |
| `@dovetail-ts/notifications` | The inbox model, the inbox components, toasts and activity feeds.        |
| `@dovetail-ts/tiptap`        | Co-edit, carets, undo, versions and comment threads for Tiptap 3.        |
| `@dovetail-ts/crdt-*`        | The CRDT engines: `crdt-yjs`, `crdt-loro` and `crdt-automerge`.          |
| `@dovetail-ts/call`          | WebRTC calls of up to 4 people (a mesh), with no UI.                     |
| `@dovetail-ts/transport-*`   | The transports: WebSocket, SSE and ActionCable.                          |
| `@dovetail-ts/server`        | The Node server, on Hono and `ws`.                                       |
| `dovetail-rails`             | The Rails gem: an ActionCable channel and model macros.                  |
| `dovetail-django`            | The Django package: the ASGI app, settings and model decorators.         |
| `dovetail-fastapi`           | The FastAPI package: one middleware.                                     |
| Hosted adapters              | Hocuspocus, Liveblocks, PartyKit, Supabase and Neon (in 1.1).            |
| `@dovetail-ts/test-support`  | Harnesses, a fake transport, a fake clock and a network switch.          |
| `@dovetail-ts/conformance`   | The protocol suite. The Node, Rails, Django and FastAPI servers pass it. |

## Where to start

- To build an app step by step, start the [tutorial](../tutorial/index.md).
- To install the packages, read [Installation](installation.md).
- To learn one feature, open its page in the Features section, for example the
  [offline queue](../features/offline-queue.md).
- To test an app that uses Dovetail, read [Test support](../testing/test-support.md).

## Status

Dovetail is released: version 2 of the npm packages is on npm, the Rails gem is on RubyGems, and
the Python packages are on PyPI.
