# Inlay: build plan

Date: 2026-12-07. Owner: Joe Gaudet. Status: Draft, approved in scope. Nothing is pushed.

Inlay is the Workbench project for co-edited document kinds: board, outline, code, whiteboard,
slides, poll, form and map. Repo `joegaudet/inlay`, npm `@inlay-ts/*`.

This plan expands §5 of the master plan ("Dovetail 2.0, Inlay and the upstream work"). The
master plan is on the handoff page https://claude.ai/artifact/9evj4awHJEvs2SZwdFVFQi (private).
The Dovetail track (D1–D19) and the upstream track (U1–U4) stay as the master plan says. This
file changes only the Inlay track, and the Dovetail items that Inlay needs.

## 1. Decisions recorded on 2026-12-07

| #   | Decision                      | Answer                                                                                                                                                                 |
| --- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G1  | Automerge reload (patch 0003) | **Accepted.** Ship it in Dovetail. U1 (repro and upstream report) is follow-up work.                                                                                   |
| G3  | Name and scope                | **Inlay, full scope.** Inlay owns the Lattice board binding. Dovetail keeps `boardMove` and marks it deprecated later.                                                 |
| G5  | Dependencies                  | **All approved:** `fast-check`, `@ember-lattice/*`, `@codemirror/*` with `y-codemirror.next`, and `socket.io` with `socket.io-client`. Socket.IO goes to Dovetail D18. |

## 2. Facts checked on this Mac (2026-12-07)

- **The name is free.** `joegaudet/inlay` does not exist. The npm scope `@inlay-ts` does not
  exist. The unscoped `inlay` package (0.0.7) is someone else's, and Inlay does not need it.
- **The patches apply.** Patches 0001–0004 from the handoff page are in
  `~/dev/inlay-handoff/files/`. `git am` applied all four to a clean `a6fade0` with no warning.
  The tests were not run again here.
- **`records.ts` needs only a map.** It calls `handle.map(name)` and then only `SharedMap`
  methods. So `@inlay-ts/core` can type a structural map, and it does not need Dovetail 2.0.
- **The test helpers are not public.** `pipe`, `sync` and `REMOTE` are in Dovetail's
  `packages/crdt/tests/engine-suite.ts`, which is not published. `@inlay-ts/conformance` must
  write them again on the public `DocHandle` API (`encodeUpdate`, `encodeStateVector`,
  `applyUpdate`).
- **Meridian is not a full template.** Meridian has no `release-kit.json`, no
  `workbench-footer.json`, no `.skillsaw` and no `docs/prd`. Dovetail has the release kit, the
  footer and `docs/adr`. Spline has `.skillsaw` and `docs/prd`. The master plan's "copied from
  Meridian at `a02acc4`" changes to the sources in I1.
- **The `gh` token works.** `gh auth token --user joegaudet` logs in as `joegaudet`.

## 3. Changes to the master plan

1. **Inlay core does not wait for Dovetail 2.0.** Patch 0003 has a _patch_ changeset. Release it
   as `@dovetail-ts/crdt-automerge` 1.1.x. Then I1–I6 and I8–I10 build against released
   Dovetail 1.x. Only I7 (`code` on `DocHandle.text`, D4) waits for Dovetail 2.0.
2. **Dovetail needs its own regression test for 0003.** Only the records convergence run of
   patch 0004 finds the Automerge bug. The small one-key test in 0004 ("keeps one whole value
   when two offline peers write one key") passes without the reload, and so did a one-key run
   with 4 peers and 300 runs. When the records tests move to Inlay, Dovetail has no test for 0003. I0 puts a seeded map-only replay of a failing convergence run into Dovetail's engine
   suite. Plain `SharedMap` sets and deletes are all that records write, so the replay needs no
   records code.
3. **The scaffold comes from Dovetail and Spline** (see I1).
4. **There is a new decision about the namespace (G13).** The 0001 comment on `DocHandle.map`
   says: "Names that start with `dovetail:` are for Dovetail." I4 writes `dovetail:meta`, and
   Inlay is a separate repo, so this breaks that rule.

## 4. Open decisions for Inlay

| #   | Decision                                                                               | Recommendation                                                                            | Needed by           |
| --- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------- |
| G4a | Create the public repo `joegaudet/inlay`                                               | Yes. You run it, or tell me to run it. It is a public action.                             | I1 push             |
| G4b | Create the npm org `inlay-ts` in the browser, as for `dovetail-ts`                     | You do it before the first release                                                        | First release       |
| G11 | The document size limit (Types NFR-4)                                                  | From the I15 report                                                                       | I15                 |
| G12 | The adoption metric and the demand for each kind                                       | —                                                                                         | PRD status Approved |
| G13 | The key for the kind and version: `inlay:meta`, or `dovetail:meta` with a Dovetail ADR | `inlay:meta`. Dovetail keeps its own prefix, and Inlay gets its own.                      | I4                  |
| G14 | First release: 0.1.0 after M2, or wait for M6                                          | 0.1.0 after M2 (core, conformance, board). The kinds come in 0.x minors. 1.0 comes at M7. | M2                  |

## 5. Packages and dependencies

`core` has no runtime dependency. Each binding has the runtime dependencies of what it binds.

| Package                                                       | Runtime dependencies                  | Peer dependencies                                                             | Dev dependencies                               |
| ------------------------------------------------------------- | ------------------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------- |
| `@inlay-ts/core`                                              | —                                     | —                                                                             | `fast-check`                                   |
| `@inlay-ts/conformance`                                       | `@inlay-ts/core`                      | `vitest`                                                                      | `@dovetail-ts/crdt-yjs`, `-loro`, `-automerge` |
| `@inlay-ts/ember` (`Outline`, `Poll`, `PresenceRing`, slides) | `@inlay-ts/core`                      | `ember-source`, Joinery, `@dovetail-ts/ember`, `@dovetail-ts/tiptap` (slides) | —                                              |
| `@inlay-ts/test-support`                                      | `@harnessed-ts/*`                     | `@inlay-ts/ember`                                                             | —                                              |
| `@inlay-ts/lattice`                                           | `@inlay-ts/core`                      | `@ember-lattice/*`                                                            | —                                              |
| `@inlay-ts/codemirror`                                        | `@inlay-ts/core`, `y-codemirror.next` | `@codemirror/*`, `@dovetail-ts/crdt` ≥ 2.0                                    | —                                              |
| `@inlay-ts/formwright`                                        | `@inlay-ts/core`                      | `@formwright/*`                                                               | —                                              |
| `@inlay-ts/spline`                                            | `@inlay-ts/core`                      | `@spline-ts/*` (after U3)                                                     | —                                              |
| `@inlay-ts/meridian`                                          | `@inlay-ts/core`                      | `@meridian-ts/draw` (after U2)                                                | —                                              |

Rules:

- Dovetail never depends on Inlay.
- `@inlay-ts/core` declares `RecordMap` (`get`, `set`, `delete`, `entries`, `onChange`), the same
  shape as Dovetail's `SharedMap`, as `packages/integrations/src/lattice.ts` does for Lattice.
- Check the npm scopes of Joinery, Formwright, Spline and Meridian at I1. The names in the table
  above are placeholders.

## 6. Work items

Each item is one pull request on a stack, as for Joinery and Dovetail. Write the test first and
see it fail, then implement. Each item has a changeset.

| #   | Item                                                                                                                                                                                                                                         | Source                     | Pts | Depends on | Blockers              | Done when                                                                                                                                                 |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- | --- | ---------- | --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| I0  | Dovetail: ship D3 (patch 0003) as `crdt-automerge` 1.1.x, with a seeded map-only replay of a failing records run as its regression test                                                                                                      | Patch 0003                 | 2   | —          | —                     | The replay fails without the reload and passes with it; a released patch version                                                                          |
| I1  | Scaffold (see the list below)                                                                                                                                                                                                                | add-to-workbench steps 1–4 | 3   | —          | G4a for the push only | `pnpm gate` passes on an empty `core`; the checker shows only the release and site items as not done                                                      |
| I2  | Move the Types PRD, its 6 mock-ups and the record ADR from patch 0002. The ADR becomes Inlay ADR 0001.                                                                                                                                       | Patch 0002                 | 2   | I1         | —                     | `prd build` and `prd check` exit 0. _Current state_ citations become cross-repo links. DEC-5 becomes "a separate repo". A changelog row records the move. |
| I3  | `@inlay-ts/core`: `rankBetween`, `compareRanks`, `Records`, `records(map)`, the tree read rule, on a structural `RecordMap`. `@inlay-ts/conformance`: `pipe`, `sync`, `REMOTE`, and the record convergence suite on Yjs, Loro and Automerge. | Types WI-1, patch 0004     | 6   | I1, I0     | —                     | The 0004 tests pass on all three engines: 10,000 moves, the same place offline, orphan, loop, 100 runs. `fast-check` replaces the seeded generator.       |
| I4  | Kind registry: `createDoc`, `openDoc`, `KindError`, the meta key (G13) with `kind` and `version`. Presence: `selection`, `view`, `PresenceRing`.                                                                                             | Types WI-2                 | 3   | I3         | G13                   | Types FR-1 and FR-14                                                                                                                                      |
| I5  | `@inlay-ts/lattice`: the board on records with a string rank. Number ranks sort first.                                                                                                                                                       | Types WI-3                 | 2   | I3         | —                     | Types FR-5. A Dovetail docs PR marks `boardMove` deprecated.                                                                                              |
| I6  | `<Inlay::Outline>`, `OutlineHarness`, Jig story: tree roles, Tab and Shift+Tab, Alt+arrows                                                                                                                                                   | Types WI-4                 | 5   | I4         | —                     | Types FR-3 and NFR-3 (axe audit, keyboard path)                                                                                                           |
| I7  | `@inlay-ts/codemirror` on `DocHandle.text`, with remote cursors                                                                                                                                                                              | Types WI-5                 | 3   | I4, D4     | Dovetail 2.0 beta     | Types FR-4                                                                                                                                                |
| I8  | Slides: ranked slide records, one Tiptap field `slide:<id>` for each slide, follow the slide                                                                                                                                                 | Types WI-7                 | 3   | I4         | —                     | Types FR-7                                                                                                                                                |
| I9  | Polls: `votes:<poll>` (one key for each user), `<Inlay::Poll>`, `PollHarness`, the text "not a secure ballot"                                                                                                                                | Types WI-8                 | 3   | I4         | —                     | Types FR-8                                                                                                                                                |
| I10 | `@inlay-ts/formwright`: `formAnswers` and field focus presence                                                                                                                                                                               | Types WI-9                 | 3   | I4         | —                     | Types FR-9                                                                                                                                                |
| I11 | `@inlay-ts/spline`: `splineSync`, JSON Canvas round trip                                                                                                                                                                                     | Types WI-6                 | 5   | I4         | U3                    | Types FR-6                                                                                                                                                |
| I12 | `@inlay-ts/meridian`: `drawSync`, follow camera (controlled `@viewState` and `@onMove`)                                                                                                                                                      | Types WI-11                | 5   | I4         | U2                    | Types FR-10 and FR-11                                                                                                                                     |
| I13 | Offline, versions and record comments for each kind                                                                                                                                                                                          | Types WI-12                | 5   | I6–I10     | —                     | Types FR-12 and FR-13                                                                                                                                     |
| I14 | Guide and stories for each kind, docs-app, demo panes                                                                                                                                                                                        | Types WI-13                | 2   | I13        | Site check-in         | A guide page for each kind                                                                                                                                |
| I15 | Latency and size benchmarks                                                                                                                                                                                                                  | Types WI-13                | 1   | I13        | G11                   | NFR-2 (250 ms p95, an assumption) and NFR-4 (a size report)                                                                                               |

Points: about 49 for Inlay, plus 2 for I0 in Dovetail.

### I1: the scaffold

Run the checker first, and use its failed items as the list:

```
GH_TOKEN=$(gh auth token --user joegaudet) node ~/.claude/skills/add-to-workbench/check.mjs \
  inlay --checkout ~/dev/inlay --remote --npm @inlay-ts/core
```

Take each part from the repo that has it:

| Part                                                                                                                        | From                                                                 |
| --------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| pnpm root, `tsconfig.*`, ESLint, Prettier, `scripts/gate.mjs`, `CLAUDE.md`, `docs/agents.md`, `.changeset/`, `ci.yml`       | Dovetail `main` (`ac91dd9`)                                          |
| `release-kit.json` and `release.yml` (written by the release kit, never by hand)                                            | The release kit in `joegaudet.github.io/ember-workbench/release-kit` |
| `workbench-footer.json` and the footer files                                                                                | The footer kit (`scripts/workbench-footer/footer.mjs`)               |
| `docs/adr/` (Markdown `NNNN-slug.md`)                                                                                       | Dovetail                                                             |
| `.skillsaw/config.json`, `docs/prd/`                                                                                        | Spline `main` (`7e4232d`)                                            |
| `docs-app/`, `test-app/` with Jig stories                                                                                   | Spline, as the newest site layout                                    |
| Empty packages: `core`, `conformance`, `ember`, `test-support`, `lattice`, `codemirror`, `formwright`, `spline`, `meridian` | New                                                                  |

## 7. Milestones

| Milestone      | Contents                                             | Gate                                                         | Release                                                           |
| -------------- | ---------------------------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------- |
| M0 Start       | I0, I1, G4a                                          | Dovetail gate on Node 24 with I0; Inlay gate on the scaffold | `crdt-automerge` 1.1.x                                            |
| M2 Inlay core  | I2–I5                                                | Inlay gate; conformance on 3 engines                         | `@inlay-ts/*` 0.1.0 (G14), with npm trusted publishing configured |
| M6 Inlay kinds | I6, I8–I10, I13–I15, then I7 after Dovetail 2.0 beta | Types FR-1 to FR-14 without FR-6 and FR-10; NFR-1 to NFR-4   | 0.x minors                                                        |
| M7 Inlay 1.0   | I11 after U3, I12 after U2                           | All kinds pass on each engine that has the needed capability | 1.0.0                                                             |

Order: I0 and I1 → I2 and I3 → I4 → {I5, I6, I8, I9, I10} → I13 → I14 and I15. I7 waits for
D4. I11 waits for U3. I12 waits for U2. None of these three holds back the other kinds.

## 8. Workbench site steps (check in first)

The sites are being reorganized, so ask before each of these steps:

- `repos.txt`, `family.json`, the gem in `_src/gems/build.mjs`, `_tests/tools.mjs` with
  `status: 'bench'`, the card in `ember-workbench/index.html`, and the bench list in
  `site-prompt.md` (add-to-workbench step 5);
- `pages.yml` and the marketing site and guide at `joegaudet.com/inlay/` (step 4);
- the homepage card when Inlay ships (step 6).

The first release uses one command, as for each Workbench tool:

```
bash ~/.claude/skills/release-workbench/release-workbench.sh --merge <branch>
```

## 9. Rules

These are the same as master plan §9:

- STE prose, checked with `npx @skillsaw/cli prose check`.
- Test first. No suppressions.
- Harnesses in `test-support` with `@harnessed-ts/should`. Jig stories in
  `test-app/app/stories/<package>/`.
- Demos and stories use Joinery.
- No commit or push without your request. Stage explicit paths. Commits end with the
  `Co-Authored-By` line.

## 10. Risks

| Risk                                                          | Mitigation                                                                                       |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| The Automerge reload is slow on large documents               | I15 measures it on Automerge. U1 removes it later.                                               |
| Spline is not released (I11)                                  | Ship the other kinds first (M6 before M7)                                                        |
| Meridian does not accept update by id (U2)                    | Map documents wait. A full replace clears a drawing in progress, so do not use it.               |
| The structural `RecordMap` drifts from Dovetail's `SharedMap` | `@inlay-ts/conformance` runs on the real engines in CI, so a type or behavior change fails there |
| The meta key clashes with Dovetail's prefix                   | G13                                                                                              |

## 11. Next step

When you approve this plan, I start M0. I0 is a Dovetail branch from `main` with patch 0003 and
its regression test. I1 is the scaffold in `~/dev/inlay`, with no push until G4a.
