# @dovetail-ts/cli

## 2.4.0

No changes in this release.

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
