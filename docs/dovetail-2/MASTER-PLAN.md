# Master plan: Dovetail 2.0, Inlay and the upstream work

Date: 2026-12-07. Owner: Joe Gaudet. Status: Draft. Nothing is pushed yet.

This file puts all the plans of this work in one place:

- The **Sheets PRD**, "Co-edited Sheets": 15 work items, 92 points.
- The **Types PRD**, "Co-edited Document Types": 13 work items, 50 points.
- The **Inlay** split: the Types work moves to a new Workbench project.
- The **upstream changes** in Automerge, Meridian, Spline and Lattice.

The two PRDs have their own work item numbers. In this file, "Sheets WI-n" and "Types WI-n"
are those numbers. The plan items have the prefixes D (Dovetail), I (Inlay) and U (upstream).

## 1. Projects and what each one owns

| Project                                       | Repo                             | Owns                                                                                                                                                                                               |
| --------------------------------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Dovetail**                                  | `joegaudet/dovetail`             | The engine layer: `DocEngine`, the capabilities `sheet` and `code`, `SharedList`, `DocHandle.text`, the engine fixes. All of the Sheets PRD. The servers (Node, Rails, Django) and the transports. |
| **Inlay** (new; the name is not approved yet) | `joegaudet/inlay`, `@inlay-ts/*` | All of the Types PRD: records, rank, the tree rule, kinds, presence, the bindings (Lattice board, Spline, Meridian, Formwright, CodeMirror), `Outline` and `Poll`                                  |
| **Meridian**                                  | `joegaudet/meridian`             | Draw changes features by id (U2)                                                                                                                                                                   |
| **Spline**                                    | `joegaudet/spline`               | A release (U3)                                                                                                                                                                                     |
| **Lattice**                                   | `joegaudet/ember-lattice`        | The workbook writer in `@ember-lattice/export` (U4)                                                                                                                                                |
| **Automerge**                                 | upstream                         | The merge bug that patch 0003 works around (U1)                                                                                                                                                    |

There are two rules about dependencies:

- **Dovetail does not depend on Inlay.**
- **Inlay depends on Dovetail only through types.** `@inlay-ts/core` declares a structural map
  interface (`get`, `set`, `delete`, `entries`, `onChange`), as Dovetail's
  `packages/integrations/src/lattice.ts` does with Lattice. Its only dev dependencies are the
  three Dovetail engines, which its tests need.

## 2. Decisions that must come first

Each decision unblocks some items. Joe Gaudet makes all of them.

| #   | Decision                                                                                      | Unblocks                         | By               |
| --- | --------------------------------------------------------------------------------------------- | -------------------------------- | ---------------- |
| G1  | Accept the Automerge reload of patch 0003, find the cause, or drop records on Automerge       | D3, I3 on Automerge              | Before D3 merges |
| G2  | ADR 0043: sheets use a CRDT, not the op log (Sheets DEC-1)                                    | D5, then all Sheets items        | 2026-12-14       |
| G3  | The name and scope of Inlay. Inlay owns the board binding (recommended).                      | I1                               | Before I1        |
| G4  | Create `joegaudet/inlay`. Check that `inlay` is free on npm and GitHub.                       | I1                               | Before I1        |
| G5  | New npm dependencies (see §8)                                                                 | D6, D8, D13, D18, I3, I8         | Before each item |
| G6  | Shared-file edits in Dovetail: root `tsconfig.json`, CI, `scripts/`, a Python tree, Ruby gems | D6, D7, D16, D17, D18            | Before each item |
| G7  | Rails gets Socket.IO in 2.0? (Sheets FW-2)                                                    | Scope of D18                     | 2026-12-14       |
| G8  | PDF: embed a Unicode font, or state the WinAnsi limit?                                        | D13                              | 2026-12-14       |
| G9  | The Django channel layer: Redis or Postgres?                                                  | D7                               | Before D7        |
| G10 | The import limits: 20 MB and 200,000 cells?                                                   | D14                              | Before D14       |
| G11 | The document size limit (Types NFR-4)                                                         | I15                              | Before I15       |
| G12 | The adoption metric, and the demand for each kind                                             | Status Approved of the Types PRD | Before Approved  |

## 3. Phase 0: start (half a day)

1. Get the patches from the handoff page (https://claude.ai/artifact/9evj4awHJEvs2SZwdFVFQi)
   or from `dovetail-2.0-plan.zip`.
2. In Dovetail, fetch `feat/joe/tracker-wi28-lattice-board-timeline` and check that it is still
   at `a6fade0`.
3. Make the branch `dovetail-2/base` from it, then run `git am` with patches 0001–0004.
4. Run `volta run --node 24.11.1 pnpm gate`. That gate was not run in the cloud session.
5. Open the Types PRD and its 6 mock-ups in a browser.
   - Run `npx @skillsaw/cli prd build` first, so that `_assets` and the index pages exist.
6. Record G1 and G3 to G4.

The patches move as follows:

| Patch                         | Goes to                                                                                              |
| ----------------------------- | ---------------------------------------------------------------------------------------------------- |
| 0001 `SharedList` and `sheet` | Dovetail D1, as it is                                                                                |
| 0002 Types PRD and record ADR | It splits. The PRD, the mock-ups and the record ADR go to Inlay I2. Dovetail has no ADR for it (D2). |
| 0003 Automerge reload         | Dovetail D3, as it is (G1)                                                                           |
| 0004 records, rank, tree rule | Inlay I3 (the code and the tests)                                                                    |

## 4. The Dovetail track: the engine and sheets, for the 2.0 major

Base: the board branch. Each item is one pull request. Write the test first: see it fail, then
implement. Each item has a changeset. The packages are in the fixed group `@dovetail-ts/*`, so
2.0 is one major release for all of them.

| #   | Item                                                                                                                                                             | Source                    | Pts | Depends on                      | Blockers                                                  | Done when                                                                                          |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | --- | ------------------------------- | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| D1  | `SharedList`, `ListDelta`, capability `sheet` (Yjs; Loro and Automerge throw `CapabilityError`)                                                                  | Sheets WI-1, patch 0001   | 5   | —                               | —                                                         | **Written.** 107 tests in the clean run; the gate on Node 24 is not run yet                        |
| D2  | The document kinds live in Inlay; Dovetail keeps the engine features                                                                                             | G3                        | 1   | —                               | G3                                                        | **Done.** ADR 0001 of Inlay records the move. Dovetail has no ADR for it                           |
| D3  | crdt-automerge: load again after a merged update                                                                                                                 | Patch 0003                | 1   | —                               | G1                                                        | **Written.** I3's convergence test passes on Automerge                                             |
| D4  | The `code` capability and `DocHandle.text(name)` (`Y.Text` on Yjs; `CapabilityError` on Loro and Automerge)                                                      | Engine part of Types WI-5 | 3   | D1                              | —                                                         | A text block in the engine suite: concurrent inserts merge (Types FR-4)                            |
| D5  | ADR 0043: sheets on a CRDT                                                                                                                                       | Sheets DEC-1              | 1   | —                               | G2                                                        | ADR, a row in `docs/plan.md`; ADR 0010 stays for the op-log bridge                                 |
| D6  | `@dovetail-ts/sheet`: `SheetDoc`, the schema, the FR-4 read rules, the convergence test (10 clients, 100 runs)                                                   | Sheets WI-2               | 8   | D1, D5                          | G5 (fast-check), G6 (root tsconfig)                       | Sheets FR-1, FR-3 and FR-4 tests; `docs/sheet-schema.md`                                           |
| D7  | `dovetail-django`: the full server                                                                                                                               | Sheets WI-12              | 13  | —                               | G6 (Python tree, CI), G9                                  | The conformance suite passes against Django (FR-15)                                                |
| D8  | `YjsSheetCollab` for the Lattice sheet: the real `SheetCollab` (`apply`, `onRemote`, `undo` and `redo` as `Promise<SheetWireOp[]>`, `setPresence`, `setEditing`) | Sheets WI-3               | 8   | D6                              | G5 (`@ember-lattice/*` 1.1.1), Sheets FW-1 spike (3 days) | The 10,000-formula benchmark passes (NFR-3)                                                        |
| D9  | `<Dovetail::Sheet>`, `SheetHarness`, Jig stories                                                                                                                 | Sheets WI-4               | 5   | D8                              | —                                                         | Latency benchmark (NFR-2), axe audit (NFR-5)                                                       |
| D10 | Offline sheets in IndexedDB                                                                                                                                      | Sheets WI-5               | 3   | D8                              | —                                                         | Reload test with `NetworkSwitch` (FR-6)                                                            |
| D11 | Sheet versions and cell comments                                                                                                                                 | Sheets WI-6               | 5   | D8                              | —                                                         | FR-8 and FR-9; threads become detached after a row delete                                          |
| D12 | Activity events and notifications                                                                                                                                | Sheets WI-7               | 3   | D11                             | —                                                         | FR-10                                                                                              |
| D13 | Browser export: XLSX, CSV (escapes `= + - @` tab CR), PDF, the menu                                                                                              | Sheets WI-8               | 8   | D6                              | G5 (IronCalc), G8, U4                                     | FR-11, FR-12 and NFR-4                                                                             |
| D14 | Browser XLSX import and the dialog                                                                                                                               | Sheets WI-9               | 5   | D13                             | G10                                                       | FR-14 and the round-trip corpus                                                                    |
| D15 | Node `sheetRoutes()`: export (403, 404, 422) and import (403, 413, 422, `Idempotency-Key`)                                                                       | Sheets WI-10              | 5   | D13, D14                        | —                                                         | FR-13 and FR-14; logs never hold cell contents                                                     |
| D16 | Rails export and import (y-rb, wasmtime)                                                                                                                         | Sheets WI-11              | 8   | D15                             | G6 (gems)                                                 | FR-17: the shared fixture gives the same values as Node                                            |
| D17 | Django export and import (pycrdt, wasmtime)                                                                                                                      | Sheets WI-13              | 5   | D7, D15                         | —                                                         | FR-13 and FR-14 on Django                                                                          |
| D18 | Socket.IO transport (`socketIoTransport`, `fallbackTransport`), the Node and Django adapters                                                                     | Sheets WI-14              | 8   | D7                              | G5 (socket.io), G7                                        | Conformance passes over Socket.IO (FR-16)                                                          |
| D19 | Guide, demo, migration page for engine authors, the 2.0 release                                                                                                  | Sheets WI-15              | 3   | D4, D9, D10, D12, D16, D17, D18 | —                                                         | `2.0.0-beta.n` on `next`, then `2.0.0` on `latest` after the gate and the demo pass on all servers |

**Spikes:**

- Sheets FW-1 (3 days): the batch interval of remote recalculation. Do it before D8.
- Sheets FW-2 (2 days): Socket.IO on Rails. Do it before D18.

**Stretch goals:**

- Sheets FW-3: sheets on Loro.
- Sheets FW-4: sheets on hosted Yjs providers.

**Order that can run in parallel:**

- D1 → D5 → D6 → D8 → {D9, D10, D11 → D12}.
- D6 → D13 → D14 → D15 → {D16, D17}.
- D7 can start on day one → D18.
- D2, D3 and D4 can start at any time.

## 5. The Inlay track: all document types

Inlay does not ship with the Dovetail 2.0 release. It ships after it, because I3 and the later
items need the D1 to D4 engine features in a released Dovetail (I4 to I13 can build against a
local link). Proposed versions:

- 0.x while Spline and Meridian block parts of it;
- 1.0 when all kinds pass the conformance suite on all engines that have the needed capability.

| #   | Item                                                                                                                                       | Source                 | Pts | Depends on | Blockers                                             | Done when                                                                                                                                    |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------- | --- | ---------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| I1  | Scaffold, copied from Meridian at `a02acc4`. See the list below.                                                                           | Split                  | 3   | —          | G3, G4                                               | `pnpm gate` passes on an empty `core`                                                                                                        |
| I2  | Move the Types PRD and its mock-ups to `docs/prd/`, and the record ADR to Inlay ADR 0001                                                   | Patch 0002             | 2   | I1         | —                                                    | `prd check` exit 0. The _Current state_ citations become cross-repo links; DEC-5 becomes "a separate repo"; a changelog row records the move |
| I3  | `@inlay-ts/core`: `rankBetween`, `records()`, the tree read rule. `@inlay-ts/conformance`: the convergence test on Yjs, Loro and Automerge | Types WI-1, patch 0004 | 5   | I1, D3     | G1; G5 (fast-check, else the seeded generator stays) | The 0004 tests pass: 10,000 moves, same place offline, orphan, loop, 100 runs                                                                |
| I4  | Kind registry: `createDoc`, `openDoc`, `KindError`, `dovetail:meta` (`kind`, `version`). Presence: `selection`, `view`, `PresenceRing`     | Types WI-2             | 3   | I3         | —                                                    | Types FR-1 and FR-14                                                                                                                         |
| I5  | `@inlay-ts/lattice`: board on records with a string rank; number ranks sort first                                                          | Types WI-3             | 2   | I3         | —                                                    | Types FR-5; Dovetail's `boardMove` is marked deprecated in its docs                                                                          |
| I6  | `<Inlay::Outline>` and `OutlineHarness`: tree roles, Tab and Shift+Tab, Alt+arrows                                                         | Types WI-4             | 5   | I4         | —                                                    | Types FR-3 and NFR-3 (axe audit, keyboard path)                                                                                              |
| I7  | `@inlay-ts/codemirror` on `DocHandle.text`, with remote cursors                                                                            | Types WI-5             | 3   | I4, D4     | G5 (`@codemirror/*`, y-codemirror.next)              | Types FR-4                                                                                                                                   |
| I8  | Slides: ranked slide records, one Tiptap field `slide:<id>` for each slide, follow the slide                                               | Types WI-7             | 3   | I4         | —                                                    | Types FR-7                                                                                                                                   |
| I9  | Polls: `votes:<poll>` (one key for each user), `<Inlay::Poll>`, `PollHarness`, "not a secure ballot"                                       | Types WI-8             | 3   | I4         | —                                                    | Types FR-8                                                                                                                                   |
| I10 | `@inlay-ts/formwright`: `formAnswers` and field focus presence                                                                             | Types WI-9             | 3   | I4         | —                                                    | Types FR-9                                                                                                                                   |
| I11 | `@inlay-ts/spline`: `splineSync`, JSON Canvas round trip                                                                                   | Types WI-6             | 5   | I4         | U3                                                   | Types FR-6                                                                                                                                   |
| I12 | `@inlay-ts/meridian`: `drawSync`, follow camera (controlled `@viewState` and `@onMove`)                                                    | Types WI-11            | 5   | I4, U2     | U2                                                   | Types FR-10 and FR-11                                                                                                                        |
| I13 | Offline, versions and record comments for each kind                                                                                        | Types WI-12            | 5   | I6–I10     | —                                                    | Types FR-12 and FR-13                                                                                                                        |
| I14 | Guide and stories for each kind, docs-app, demo panes                                                                                      | Types WI-13            | 2   | I13        | —                                                    | A guide page for each kind                                                                                                                   |
| I15 | Latency and size benchmarks                                                                                                                | Types WI-13            | 1   | I13        | G11                                                  | NFR-2 (250 ms p95, an assumption), NFR-4 (size report)                                                                                       |

The I1 scaffold has these parts:

- `CLAUDE.md`
- `release-kit.json`
- `workbench-footer.json`
- `.skillsaw/config.json`
- `docs/adr`, `docs/prd` and `docs/site`
- `docs-app`
- `test-app` with Jig stories
- the packages `core`, `conformance`, `ember`, `test-support`, `lattice`, `spline`, `meridian`,
  `formwright` and `codemirror`

**Spikes:**

- Types FW-1 (5 days): native `LoroMovableList` and `LoroTree` behind the `Records` interface.
- Types FW-2 (3 days): one key for each field compared with one value for each record. Count the
  lost edits.

**Stretch goals:**

- Types FW-3: trusted polls through the store feed. It needs server work in Dovetail.
- Types FW-4: rich-text form fields.

**Order:**

- I1 → I2 and I3 → I4 → {I5, I6, I7, I8, I9, I10} → I13 → I14 and I15.
- I11 waits for U3, and I12 waits for U2. They do not hold back the other kinds.

## 6. The upstream track

| #   | Item                                                                                                                                 | Repo      | Pts             | Blocks                    | Done when                                                                                                                           |
| --- | ------------------------------------------------------------------------------------------------------------------------------------ | --------- | --------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| U1  | Make a small repro of the merge bug (concurrent writes to one map key: the view in memory differs from `load(save())`) and report it | Automerge | Unknown         | Removing the reload of D3 | An issue with a repro. The repro with one key, 4 peers and 300 runs did not fail; the failing case has many keys, moves and deletes |
| U2  | Draw: add, update and remove features by id, not "A new array replaces all features" (`packages/draw/src/draw.gts:25`)               | Meridian  | 3 (Types WI-10) | I12                       | A drawing in progress stays after a remote change                                                                                   |
| U3  | Release Spline. The README says "It is not released yet."                                                                            | Spline    | Unknown         | I11                       | `@spline-ts/core` and `@spline-ts/ember` on npm                                                                                     |
| U4  | The workbook writer in `@ember-lattice/export` (Sheets WI-8)                                                                         | Lattice   | Part of D13     | D13                       | An XLSX with all sheets and formulas                                                                                                |

## 7. Milestones

| Milestone                | Contents                        | Gate                                                       |
| ------------------------ | ------------------------------- | ---------------------------------------------------------- |
| M0 Start                 | Phase 0, and decisions G1 to G4 | `pnpm gate` passes on the base branch with D1 and D3       |
| M1 Engine 2.0            | D1 to D5                        | Engine suite on 3 engines; ADR 0043                        |
| M2 Inlay core            | I1 to I5                        | Inlay gate; conformance on 3 engines                       |
| M3 Sheets in the client  | D6 and D8 to D12                | Sheets NFR-1, NFR-2, NFR-3 and NFR-5                       |
| M4 Sheets on the servers | D7 and D13 to D18               | Conformance on Node, Rails and Django, and over Socket.IO  |
| M5 Dovetail 2.0.0        | D19                             | Beta on `next`, then `latest`                              |
| M6 Inlay kinds           | I6 to I10, I13 to I15           | Types FR-1 to FR-14 without FR-6 and FR-10; NFR-1 to NFR-4 |
| M7 Inlay 1.0             | I11 and I12, after U2 and U3    | All kinds                                                  |

Points:

- Dovetail: 92 (Sheets) + 3 (D4) + 3 (D2, D3, D5) = 98.
- Inlay: about 50, plus the scaffold and the move (5).
- Upstream: U2 is 3; the others are Unknown.

## 8. Approvals (Dovetail and Inlay rules: ask the maintainer)

| Kind        | Item                                                                                                        | Needed by                     |
| ----------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------- |
| npm         | `fast-check`                                                                                                | D6, I3                        |
| npm         | `@ember-lattice/*` (on npm; the sheet package is at 1.1.1, although ADR 0010 says that it is not on npm)    | D8, D9, I5                    |
| npm         | `@ironcalc/wasm-xlsx`, IronCalc                                                                             | D6 (computed values), D8, D13 |
| npm         | `socket.io-client`; `socket.io` as a direct dependency (today it comes only through `testem`)               | D18                           |
| npm         | `@codemirror/*`, `y-codemirror.next`                                                                        | I7                            |
| Shared file | Root `tsconfig.json`: `packages/sheet`, `packages/transport-socketio`                                       | D6, D18                       |
| Shared file | `.github/workflows/`, `scripts/gate.mjs`: Django tests, conformance on Django and Socket.IO                 | D7, D18                       |
| Tree        | `python/` for `dovetail-django`, with the Postgres tables `dovetail_doc_update` and `dovetail_notification` | D7                            |
| Gems        | `y-rb`, `wasmtime`                                                                                          | D16                           |
| Repo        | `joegaudet/inlay`                                                                                           | I1                            |

## 9. Rules for each item

These rules come from Dovetail `CLAUDE.md`, `docs/agents.md` and skillsaw. Inlay copies them.

- Write ASD-STE100 prose in code comments, docs, ADRs and PRDs.
  - Run `npx @skillsaw/cli prose check` on each ADR and PRD.
- Write the test first and see it fail, then implement. Do not use suppressions.
- Put component harnesses in `test-support`, with `@harnessed-ts/should`. Put Jig stories in
  `test-app/app/stories/<package>/`.
- Do not edit a shared file or add a dependency without the maintainer.
- Record each changed decision in an ADR and in `docs/plan.md`.
  - Dovetail ADRs are Markdown files named `NNNN-slug.md`.
  - `skillsaw adr new` does not read them, so it numbers from 0001.
- After each PRD change:
  - set _Updated_;
  - add a changelog row ("Joe Gaudet (agent)" for agent edits);
  - run `prd build` and `prd check` until the exit code is 0.
- When a work item starts, add a changelog row and add the pull request under _Related_.
- For commits:
  - end each message with the `Co-Authored-By` line;
  - stage explicit paths;
  - do not push for the user.

## 10. Risks

| Risk                                                            | Likelihood | Impact | Mitigation                                                                              |
| --------------------------------------------------------------- | ---------- | ------ | --------------------------------------------------------------------------------------- |
| The Automerge reload (D3) is too slow on large documents        | Medium     | Medium | U1; G1 can drop records on Automerge                                                    |
| Spline is not released, so I11 is blocked                       | High       | Medium | Ship the other kinds first (M6 before M7)                                               |
| Meridian does not accept U2                                     | Medium     | Medium | Map documents wait. A full replace clears a drawing in progress, so it is not an option |
| The dependency approvals (G5) are late                          | Medium     | High   | Items without new dependencies go first: D2 to D5, D7, I1 to I6, I8 to I10              |
| Inlay builds against Dovetail features that are not released    | Medium     | Medium | A local link until 2.0.0; Inlay 0.x pins `^2.0.0-beta`                                  |
| One value for each record loses a concurrent edit of two fields | Medium     | Low    | Types FW-2 measures it                                                                  |
| The board branch moves before Phase 0                           | Medium     | Low    | `git apply --3way`; the known conflict is `packages/crdt/src/index.ts`                  |

## 11. State at handoff

Written and tested in the cloud session:

| Patch | Contents                                                |
| ----- | ------------------------------------------------------- |
| 0001  | D1                                                      |
| 0002  | Types PRD and the record ADR. It splits into I2 and D2. |
| 0003  | D3                                                      |
| 0004  | I3 code. It is in Inlay, not in Dovetail                |

The checks: 178 tests passed; `tsc`, ESLint and Prettier were clean; `prd check` gave exit 0;
`design check` passed on the 6 mock-ups; `git am` applied on a clean `a6fade0`.

Not done:

- the full gate on Node 24;
- a browser check of the PRD page and the mock-ups.

Sources:

- The patches, `HANDOFF.md`, `PLAN.md` and `README.md` are on the handoff page:
  https://claude.ai/artifact/9evj4awHJEvs2SZwdFVFQi (private).
- The same files are in `dovetail-2.0-plan.zip`.
