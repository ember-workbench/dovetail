# Copy the source

Use the Dovetail components from npm, or copy their source into your app and own it. The
`dovetail` command of `@dovetail-ts/cli` copies a part, as the `add` command of shadcn/ui does.

Most apps install Dovetail from npm (read [Installation](installation.md)) and get each fix with
an update. To change the markup or the behavior of a component, not only its look, copy it into
your app. Then you can edit it.

```bash
npx @dovetail-ts/cli add connection-badge
```

```text
Created app/dovetail/ember/components/dovetail/connection-badge.gts
Created app/dovetail/ember/services/dovetail.ts
Created app/dovetail/ember/status.ts
Created app/dovetail/ember/message.ts
Created app/dovetail/ember/i18n.ts
Created app/dovetail/ember/messages.ts
Created app/dovetail/ember/live.ts
Created app/dovetail/ember/-private/status-dot.gts
```

The CLI writes the badge into `app/dovetail/`. It also writes each file that the badge imports:
the `dovetail` service, the status text and the built-in strings. The copies keep the folder
layout of the package, so a relative import in a copy finds the other copies. Then the CLI
installs the npm packages that the copies import and that your app does not have, with the
package manager of your lockfile.

Import a copy from your app by its path:

```gts
import ConnectionBadge from 'my-app/dovetail/ember/components/dovetail/connection-badge.gts'

<template><ConnectionBadge /></template>
```

## The parts

`npx @dovetail-ts/cli list` shows the names. Give one or more names to `add`, or give `--all`.

- From `@dovetail-ts/ember`: `ai-response`, `audit-trail`, `avatar-stack`, `comments`,
  `connection-badge`, `dead-letters`, `editor`, `field-presence`, `job-list`, `job-progress`,
  `live-cursors`, `presence`, `record-lock`, `support-chat`, `support-inbox`, `sync-status`,
  `tile`, `tile-grid`, `typing` and `webhook-log`.
- From `@dovetail-ts/notifications`: `activity-feed`, `inbox`, `inbox-button` and
  `toast-bridge`.
- From `@dovetail-ts/inspector`: `dovetail-inspector`.
- The transports: `transport-ws`, `transport-sse` and `transport-cable`. Copy a transport to
  make a transport of your own. The copy keeps `parseMessage` of `@dovetail-ts/protocol`, so each frame still goes
  through the same check. Read [Transports](../features/transports.md).

The copies are TypeScript (`.gts` and `.ts`), as the source of Dovetail is. Your app needs
TypeScript and `@babel/plugin-transform-typescript` in its Babel config. The CLI tells you when
your `package.json` does not have `typescript`.

## What stays on npm

A copy is the layer of the component. Its dependencies stay in packages:

- **The client.** `@dovetail-ts/core` (the connection, the queue and presence), the protocol,
  the CRDT engines, the Tiptap binding and the store feed. Update them with your package manager.
- **The styles.** The components use the Joinery components and tokens of
  `@ember-joinery/ember`. Load the Joinery CSS, as [Installation](installation.md) tells you.
- **The tests.** A copy keeps the `data-test-dovetail-*` attributes, so the harnesses of
  `@dovetail-ts/test-support` find your copy. Read [Harnesses](../testing/harnesses.md).

```gts
import { render } from '@ember/test-helpers'
import { ember } from '@harnessed-ts/ember'
import { ConnectionBadgeHarness } from '@dovetail-ts/test-support'
import ConnectionBadge from 'my-app/dovetail/ember/components/dovetail/connection-badge.gts'

await render(<template><ConnectionBadge /></template>)
const badge = new ConnectionBadgeHarness(ember())
await badge.state.should.equal('online')
```

## The dovetail service

The badge, the sync status, the dead letters, the editor and the presence component use the
`dovetail` service. A copy of one of them has a copy of the service, at
`ember/services/dovetail.ts`. Keep `@dovetail-ts/ember` in your app: it registers the service.
When you change your copy of the service, export it from `app/services/dovetail.ts`. Then the app
uses your copy and not the service of the package:

```ts
// app/services/dovetail.ts
export { default } from '../dovetail/ember/services/dovetail.ts'
```

## dovetail.json

The first `add` writes `dovetail.json` in the root of your app. It has the folder of the copies,
and a hash of each file that the CLI wrote. With the hashes, a later `add` knows a copy that you
changed from a copy that you did not change:

```json
{
  "path": "app/dovetail",
  "files": {
    "ember/components/dovetail/connection-badge.gts": "d697…",
    "ember/services/dovetail.ts": "cf21…"
  }
}
```

Commit it with the copies. To put the copies in a different folder, give `--path` on the first
`add` (`npx @dovetail-ts/cli add connection-badge --path app/sync`). After that, `--path` must be
the path in the file. To move the copies, move the files and change `path`.

## Update a copy

Your copies do not change when Dovetail changes. To update a copy, run `add` again with the
version that you want. The CLI updates each copy that you did not change. It does not overwrite a
copy that you changed: it asks, or it keeps your file and tells you.

```bash
npx @dovetail-ts/cli@latest add connection-badge --dry-run
npx @dovetail-ts/cli@latest add connection-badge --diff connection-badge.gts
npx @dovetail-ts/cli@latest add connection-badge --overwrite
```

1. `--dry-run` shows each file as `create`, `update`, `overwrite` or `unchanged`, and the npm
   packages that the CLI installs. Line endings and a missing last newline are not changes.
2. `--diff` shows the change to a file. With no file name, it shows the first five changed files.
3. `--overwrite` writes the files of the new version over your files. With no `--overwrite`, the
   CLI asks before it replaces a file that you changed. With `--yes`, or in CI with no terminal,
   it keeps your files and shows their names.

## Options

```bash
npx @dovetail-ts/cli add [parts...] [options]
```

| Option          | Short | What it does                                                                             |
| --------------- | ----- | ---------------------------------------------------------------------------------------- |
| `--yes`         | `-y`  | Do not ask. Files that you changed stay as they are.                                     |
| `--overwrite`   | `-o`  | Overwrite the files that exist.                                                          |
| `--cwd <cwd>`   | `-c`  | The folder of your app. The default is the current folder.                               |
| `--all`         | `-a`  | Add all the parts.                                                                       |
| `--path <path>` | `-p`  | The folder of the copies. The default is the path in `dovetail.json`, or `app/dovetail`. |
| `--silent`      | `-s`  | Show no output.                                                                          |
| `--dry-run`     |       | Show the changes, and write nothing.                                                     |
| `--diff [file]` |       | Show the diffs: the first five changed files, or the named file.                         |
| `--view [file]` |       | Show the files of this version: the first five, or the named file.                       |

They are the options of the `add` command of shadcn/ui, with the same names.

## What you cannot copy

- **The client packages.** The core, the protocol, the CRDT engines, the Tiptap binding, the store
  feed and the hosted adapters stay npm packages.
- **The servers and the test tools.** The Node server, the conformance suite, the test support and
  the agent skills do not go in the code of an Ember app.
