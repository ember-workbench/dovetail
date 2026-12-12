# @dovetail-ts/cli

Copy the components of [Dovetail](https://ember-workbench.dev/dovetail/) into your Ember app,
and update them: the `add` command of shadcn/ui, for Ember. The command is `dovetail`.

```bash
npx @dovetail-ts/cli add connection-badge
```

This command writes the source of the connection badge into `app/dovetail/`. It also writes the
files that the badge imports: the `dovetail` service, the status text and the built-in strings.
Then it installs the npm packages that the copies import, for example `@dovetail-ts/core` and
`@ember-joinery/ember`. You own the copies. Change them as necessary.

`npx @dovetail-ts/cli list` shows the parts that you can copy:

- From `@dovetail-ts/ember`: `avatar-stack`, `connection-badge`, `dead-letters`, `editor`,
  `live-cursors`, `presence`, `sync-status` and `typing`.
- From `@dovetail-ts/notifications`: `activity-feed`, `inbox`, `inbox-button` and
  `toast-bridge`.
- From `@dovetail-ts/inspector`: `dovetail-inspector`.
- The transports: `transport-ws` (`@dovetail-ts/transport-ws`), `transport-sse`
  (`@dovetail-ts/transport-sse`) and `transport-cable` (`@dovetail-ts/transport-cable`). The
  `transport-cable` copy also gets `actioncable.d.ts`, the types of `@rails/actioncable`.

The core client, the protocol, the CRDT engines and the store feed stay npm packages. A copy
imports them. A transport copy keeps `parseMessage` of `@dovetail-ts/protocol`, so each frame
that it gets still goes through the same check.

## What you must do

- **The `dovetail` service.** The components of `@dovetail-ts/ember` use the `dovetail`
  service. Install `@dovetail-ts/ember`, which gives the service. Or make
  `app/services/dovetail.ts` export your copy:

  ```ts
  export { default } from '../dovetail/ember/services/dovetail.ts'
  ```

- **The Joinery styles.** The components use the Joinery components and tokens. Load the
  Joinery CSS in your app, as the
  [installation page](https://ember-workbench.dev/dovetail/guide/getting-started/installation.md)
  tells you.
- **TypeScript.** The copies are `.gts` and `.ts` files. Your app needs TypeScript and
  `@babel/plugin-transform-typescript`.

The copies keep the markup of the components, so the harnesses of `@dovetail-ts/test-support`
find your copies.

## Commands

```bash
dovetail add [parts...] [options]
dovetail list
```

| Option          | Short | What it does                                                                       |
| --------------- | ----- | ---------------------------------------------------------------------------------- |
| `--yes`         | `-y`  | Do not ask. Files that you changed stay as they are.                               |
| `--overwrite`   | `-o`  | Overwrite the files that exist                                                     |
| `--cwd <cwd>`   | `-c`  | The folder of your app (default: the current folder)                               |
| `--all`         | `-a`  | Add all the parts                                                                  |
| `--path <path>` | `-p`  | The folder of the copies (default: the path in `dovetail.json`, or `app/dovetail`) |
| `--silent`      | `-s`  | Show no output                                                                     |
| `--dry-run`     |       | Show the changes, and write nothing                                                |
| `--diff [path]` |       | Show the diffs: the first five changed files, or the named file. Writes nothing    |
| `--view [path]` |       | Show the files of this version: the first five, or the named file. Writes nothing  |

The first `add` writes `dovetail.json`: the path of the copies, and a hash of each file that it
wrote. Later commands read it. Commit it with the copies.

`dovetail --version` shows the version. `--help` shows the usage.

## Update the copies

Run `add` again with the version that you want. A copy that you did not change gets the new
version. The CLI never overwrites a copy that you changed without a question:

```bash
npx @dovetail-ts/cli@latest add connection-badge --dry-run                   # the files that change
npx @dovetail-ts/cli@latest add connection-badge --diff connection-badge.gts  # the change to one file
npx @dovetail-ts/cli@latest add connection-badge --overwrite                 # use the new version
```

The guide page
[Copy the source](https://ember-workbench.dev/dovetail/guide/getting-started/copy.md) has the
details.
