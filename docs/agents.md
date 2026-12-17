# Rules for every Dovetail agent

Each agent that works on Dovetail (local or in the cloud) follows these rules. `AGENTS.md` has the full list of shared files that an agent must not edit.

- Read `AGENTS.md`, `docs/plan.md`, `docs/protocol.md`, `docs/gate.md` and `docs/adr/` in your worktree first.
- Write all prose (comments, docs, READMEs, commit messages) in ASD-STE100 Simplified Technical English.
- TDD for every behavior: write the test, run it, see it fail, then implement to green.
- No suppression: no `@ts-ignore`, `@ts-expect-error` to hide errors, `eslint-disable`, skipped tests, `.todo`, or widened types.
- Every component test, guide sample and demo test uses a Harnessed harness (in `@dovetail-ts/test-support`, on `DovetailHarness`/`ComponentHarness`) and `@harnessed-ts/should` matchers (`await h.x.should.equal(v)`). Never `assert.*`, `expect(...)` or raw DOM queries in component tests. Plain unit tests of non-UI code may use Vitest `expect`.
- Do not edit shared root files (root package.json, pnpm-workspace.yaml, tsconfig references, eslint/prettier/vitest config, CI, lockfile) unless your brief says so. If you truly need a new dependency, add it to your own package's package.json and run `pnpm install`; say so in your report.
- Run the gate with `volta run --node 24.11.1 pnpm gate`. It must pass before each commit.
- Commit with explicit paths (never `git add .`). Messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never push. Never create GitHub repos, PRs, tags, or publish.
- Check library APIs with context7 or the package source in node_modules, not memory.
- Report honestly: branch, last SHA, gate result with counts per step, what is done, what is not, and any decision you made (record design decisions as a new ADR in `docs/adr/`, numbered from the next free number plus your agent letter if needed, e.g. `0011-...`).

## The waves

The maintainer merges each wave into `feat/joe/dovetail-v1` and runs the gate before the next
wave starts. Each agent works on its own branch from `feat/joe/dovetail-v1`.

| Wave | Milestones       | Packages and folders                                                                        |
| ---- | ---------------- | ------------------------------------------------------------------------------------------- |
| 1    | M0               | All shared files (done)                                                                     |
| 2    | M1+M2, M3, M5    | core and warp-drive; crdt, crdt-yjs and tiptap; server, transports, conformance and `ruby/` |
| 3    | M4, M4.5, M6, M7 | ember (components); notifications; crdt-loro and crdt-automerge; the hosted adapters        |
| 4    | M8, M9           | integrations and inspector; docs-app, docs/site, test-app stories and the demo              |
