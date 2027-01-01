# The gate

One command runs each check of Dovetail:

```bash
volta run --node 24.11.1 pnpm gate
```

CI (`.github/workflows/ci.yml`) runs `pnpm gate` and nothing else, so a green local gate is a
green CI. Before the gate, CI only installs: Node 24.11.1, pnpm and the npm packages, and for the
part `servers` Ruby 3.3, Python 3.13, uv 0.11.32 and the gems. `scripts/gate.test.mjs` checks that
CI runs no other check.

CI runs the gate in five jobs at the same time. Each job runs one part, `pnpm gate --part <part>`.
The job `gate` waits for all of them, and passes only when each one passed. The parts are in
`PARTS` of `scripts/gate.mjs`:

| Part      | Steps                                           |
| --------- | ----------------------------------------------- |
| `checks`  | `format`, `build`, `lint`, `typecheck`, `unit`. |
| `ember`   | `build`, `ember`.                               |
| `guide`   | `build`, `guide`.                               |
| `servers` | `ruby`, `python`, `conformance`.                |
| `site`    | `build`, `site`.                                |

When you add a step, put it in a part. `scripts/gate.test.mjs` fails when a step is in no part, or
when a part has no job.

## Before the first run

1. Install Node 24 with volta. The default Node 22 stops ESLint with
   `ERR_REQUIRE_CYCLE_MODULE`. The gate stops at once on a Node older than 24.
2. Run `volta run --node 24.11.1 pnpm install`.
3. Run `bundle install` in `ruby/dovetail` and in `ruby/dovetail-rails`.
4. Install Python 3.11 or newer and `uv`: `pipx install uv==0.11.32` (or `pip install uv`). The
   `python` step stops at once with this command when `uv` is missing. `uv` installs the Python
   packages in `node_modules/.cache/dovetail-python/`.
5. Make sure that Google Chrome is installed. The Ember tests and the guide tests run in headless
   Chrome (`testem.cjs`). `CHROME_BIN` names another Chrome or Chromium.

## The steps

The gate runs the steps in this order and stops at the first step that fails. At the end, it
shows a summary with `pass` or `FAIL` for each step.

| Step          | Command             | What it checks                                                           |
| ------------- | ------------------- | ------------------------------------------------------------------------ |
| `format`      | `pnpm format:check` | Prettier.                                                                |
| `build`       | `pnpm build`        | `tsc --build` writes all declarations. Then each package builds.         |
| `lint`        | `pnpm lint`         | ESLint.                                                                  |
| `typecheck`   | `pnpm typecheck`    | `tsc --build`, the tools project, and `ember-tsc` in each app and addon. |
| `unit`        | `pnpm test`         | Vitest (`packages/*/tests`), the script tests and the CLI tests.         |
| `ember`       | `pnpm test:ember`   | The render tests and the story tests of `test-app`, in Chrome.           |
| `guide`       | `pnpm test:guide`   | The guide tests of `docs-app`, in Chrome.                                |
| `ruby`        | `pnpm test:ruby`    | `bundle exec rspec` in each gem.                                         |
| `python`      | `pnpm test:python`  | `sh python/check.sh`: Ruff, pytest, and the Python conformance run.      |
| `conformance` | `pnpm conformance`  | The conformance suite (`packages/conformance/suite`).                    |
| `site`        | `pnpm site:gate`    | The guide, the demo, the stories and the site, as `pages.yml` builds.    |

To run the gate from one step to the end, use `--from`:

```bash
volta run --node 24.11.1 pnpm gate --from ember
```
