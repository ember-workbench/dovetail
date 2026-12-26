# Installation

## Install the client packages

Dovetail needs ember-source 6.12 or later. The Ember packages are v2 add-ons. Install the core,
the store sink, the Ember add-on and a transport:

```bash
pnpm add @dovetail-ts/core @dovetail-ts/warp-drive @dovetail-ts/ember @dovetail-ts/transport-ws
```

`@dovetail-ts/ember` has the editor, so it has these peer dependencies. Install them too:

```bash
pnpm add yjs @tiptap/core @tiptap/pm @tiptap/starter-kit @tiptap/y-tiptap \
  @tiptap/extension-collaboration @tiptap/extension-collaboration-caret
```

Add more packages when you need them:

| Package                           | Use                                                    |
| --------------------------------- | ------------------------------------------------------ |
| `@dovetail-ts/notifications`      | The inbox, toasts and activity feeds.                  |
| `@dovetail-ts/tiptap`             | Co-edit in a Tiptap editor of your own.                |
| `@dovetail-ts/crdt-loro`          | The Loro engine.                                       |
| `@dovetail-ts/crdt-automerge`     | The Automerge engine (no Tiptap binding).              |
| `@dovetail-ts/transport-sse`      | The SSE transport.                                     |
| `@dovetail-ts/transport-socketio` | The Socket.IO transport.                               |
| `@dovetail-ts/transport-cable`    | The ActionCable transport, for the Rails gem.          |
| `@dovetail-ts/hocuspocus`         | Doc sync and presence on a Hocuspocus server.          |
| `@dovetail-ts/liveblocks`         | Doc sync, presence and the store feed on Liveblocks.   |
| `@dovetail-ts/partykit`           | Doc sync, presence and the store feed on PartyKit.     |
| `@dovetail-ts/supabase`           | The store feed and presence on Supabase Realtime.      |
| `@dovetail-ts/call`               | WebRTC calls of up to 4 people (a mesh), with no UI.   |
| `@dovetail-ts/test-support`       | Harnesses and fakes for your tests (a dev dependency). |

Or copy the source of a component or a transport into your app, so that you can change it
([Copy the source](copy.md)):

```bash
npx @dovetail-ts/cli add connection-badge
```

## Install a server

For a Node server:

```bash
pnpm add @dovetail-ts/server
```

For Rails, add the gem and run the generator:

```bash
bundle add dovetail-rails
bin/rails generate dovetail:install
```

For Django, install the package and add `dovetail_django` to `INSTALLED_APPS`:

```bash
pip install dovetail-django
python manage.py migrate
```

For FastAPI, install the package and add the middleware:

```bash
pip install dovetail-fastapi
```

Read [Node server](../servers/node-server.md), [Rails](../servers/rails.md),
[Django](../servers/django.md) and [FastAPI](../servers/fastapi.md) for the next steps. Read [Security](../servers/security.md) before you go to production.

## Use the Joinery styles

The components use the Joinery components and tokens. Load the Joinery tokens and the Joinery
CSS in your app, as the Joinery guide tells you. The status dots use two tokens of their own:
`--dovetail-online` and `--dovetail-away`. Set them to change the colors.
