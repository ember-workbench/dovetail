# Dovetail

The plan and every decision behind it: [docs/plan.md](docs/plan.md). The decisions are in
[docs/adr/](docs/adr/). The wire protocol is in [docs/protocol.md](docs/protocol.md). Change a
decision only with the maintainer's agreement, and record the change in the plan and in an ADR.

## The gate

Use Node 24. The default Node 22 of this machine stops ESLint with `ERR_REQUIRE_CYCLE_MODULE`.

```bash
volta run --node 24.11.1 pnpm install
volta run --node 24.11.1 pnpm gate
```

`pnpm gate` runs each check that CI runs: format, build, lint, typecheck,
unit tests, Ember tests (headless Chrome), guide tests, the Ruby specs, the Python checks
(`sh python/check.sh`, with `uv`), conformance and the site
build (the guide, the demo, the stories and the site, as `pages.yml` builds them). CI runs
`pnpm gate` and nothing else, one part in each job. [docs/gate.md](docs/gate.md) has the details.

## Shared files: do not edit them

Milestone M0 made all the shared files. A later milestone works only in its own package and
in its own folders of `test-app`, `docs-app` and `docs/`. Do not edit these files:

- The root files: `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml` (only `pnpm install`
  changes it), the `tsconfig*.json` files, `eslint.config.js`, `vitest.config.ts`,
  `.prettierrc.json`, `.prettierignore`, `.gitignore`, `.changeset/config.json`.
- `.github/workflows/` and `scripts/`.
- `test-app` and `docs-app` config: `package.json`, `vite.config.mjs`, `babel.config.mjs`,
  `testem.cjs`, `config/`, `tests/test-helper.ts`, `tests/index.html`, `jig/`.

If a change to a shared file is necessary, stop and tell the maintainer.

The third-party dependencies are installed. A package that needs a dependency that it does not
have yet must ask the maintainer, because a new dependency changes the lockfile.

## The packages

Two kinds of package. The kind of each package is fixed.

- **Ember addons (v2):** `ember`, `notifications`, `inspector`. They build with Rollup and
  `@embroider/addon-dev`, and `ember-tsc` checks them. Their decorators are the Ember ones
  (`@tracked`). Their unit tests run in Vitest. Their render tests go in
  `test-app/tests/<package>/`.
- **Plain TypeScript:** all the other packages. `tsc --build` writes the declarations and `tsup`
  writes the JavaScript. Each one is a reference of the root `tsconfig.json`.

In each package, the unit tests are `tests/**/*.test.ts`. Vitest runs them from the root
(`pnpm test`). A test imports the source of other packages: `@dovetail-ts/<name>` resolves to
`packages/<name>/src/index.ts`, and `@dovetail-ts/<name>/<entry>` to `src/<entry>.ts`. A test
that needs a DOM starts with `// @vitest-environment jsdom`.

The shared contracts that M0 made:

- `@dovetail-ts/protocol`: the messages, `parseMessage` (the trust boundary), the version
  negotiation, the `notification` resource and the per-user room, and the `Transport`
  interface. Each transport and each server implements `Transport` and calls `parseMessage`.
- `@dovetail-ts/crdt`: the `DocEngine` and `DocStorage` interfaces. M2 implements `DocStorage`
  on IndexedDB in `@dovetail-ts/core`, next to the write queue. M3 uses only the interface, and
  `MemoryDocStorage` in its tests.
- `@dovetail-ts/test-support`: `FakeHub` (the in-page transport for tests),
  `FakeClock`, `installFakeIndexedDB`, `NetworkSwitch` and `DovetailHarness`. `FakeClock` has
  the timer methods of the browser (`now`, `setTimeout`, `clearTimeout`, `setInterval`,
  `clearInterval`), so code that takes a clock takes it.
- `@dovetail-ts/server/browser`: `inPageServer()`, a full server and transport in the page, with
  no Node code. App code (the demo and the Jig stories) uses it, because the lint rule
  `ember/no-test-support-import` refuses test-support in `app/`.
- `@dovetail-ts/conformance`: `conformanceCases()`. Add a case for each protocol change.

## Rules

- Write the test first, and see it fail. Then write the code.
- No suppression: no `@ts-ignore`, no `eslint-disable`, no skipped tests, no wider types.
- Each component has a harness in `@dovetail-ts/test-support` that extends `DovetailHarness`
  (a `ComponentHarness` of `@harnessed-ts/core`). Harnesses live only there, because the apps
  compile legacy decorators.
- All component, guide and demo tests use the harnesses and the `@harnessed-ts/should` matchers
  (`await h.badge.state.should.equal('offline')`). They do not use `assert.*`, `expect(...)` or
  raw DOM queries. Unit tests of plain logic use Vitest `expect`.
- Each component has Jig stories in `test-app/app/stories/<package>/`.
- The live demo of the marketing page (M9) is a route of `test-app`. `pnpm demo:build` builds
  it with `DOVETAIL_DEMO=1` into `docs/site/demo/`, and `pnpm site:build` runs it.
- Components use Joinery components and tokens.
- `protocol` has no runtime dependency, and imports nothing from Ember.
- Commit on each gate pass. Stage explicit paths. Do not push.
- Write all prose in ASD-STE100 Simplified Technical English.

## Agent skills

Follow the [Skillsaw setup](README.md#skillsaw-setup) in a fresh checkout.
Keep Skillsaw pages in the repository for local preview.

<!-- skillsaw:start -->

## skillsaw skills

This repo uses the skillsaw skills. Each skill is a folder with a `SKILL.md` file.

- Skills: `.agents/skills/<name>/SKILL.md`. Read the file of a skill before you do its task.
- Rules: `.agents/rules/*.md`. Obey each rule in all work.
- Procedures: `.agents/procedures/*.md`. Read one only when a skill names it.
- Each skill starts with an interview. Ask only the questions that the repo does not answer.
- After an install, do the `.agents/skills/configure/SKILL.md` skill one time: it sets the
  livery, the folders and the issue tracker of the repo.

<!-- skillsaw:end -->
