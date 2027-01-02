# @dovetail-ts/cli

## 2.5.0

No changes in this release.

## 2.4.0

### Patch Changes

- 241c458: `add` finds the package manager of a monorepo: it looks for the lockfile, or for `packageManager`
  in `package.json`, from the folder of your app up to the root of your Git repo. Before, it ran
  `npm install` in an app of a pnpm, yarn or bun monorepo.

  It also stops when the folder of `--cwd` does not exist, and when `--path` is empty and the record
  has another path. It names the JSON file that is not valid, and it accepts a folder such as `..foo`.

## 2.3.1

No changes in this release.

## 2.3.0

No changes in this release.

## 2.2.0

### Minor Changes

- 7a755de: The new `@dovetail-ts/cli` package copies the source of the Dovetail components and transports
  into your Ember app, as the `add` command of shadcn/ui does:
  `npx @dovetail-ts/cli add connection-badge`. Its command is `dovetail`. `list` shows the parts.
  `add` again updates a copy that you did not change, and `--dry-run`, `--diff` and `--view` show
  the changes first.
