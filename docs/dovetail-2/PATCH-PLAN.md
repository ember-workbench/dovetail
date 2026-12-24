# Dovetail 2.0: co-edited sheets and document types, a plan in patches

One patch series for two PRDs:

- **Sheets:** the PRD "Co-edited Sheets" (Draft, 2026-12-07, owner Joe Gaudet), from
  `Dovetail_knowledge_base.zip`. 15 work items, 2 spikes, 2 stretch goals.
- **Types:** the PRD "Co-edited Document Types" (Draft, 2026-12-07), new in patch 0002 of this
  zip. It covers board, outline, code, whiteboard, slides, poll, form and map documents
  (Meridian). 13 work items, 2 spikes, 2 stretch goals. Sheets stay in the Sheets PRD.

Both PRDs change `EngineCapabilities` (`sheet`, then `code`), so both go in one 2.0 major release.

## Base branch

The series applies to `feat/joe/tracker-wi28-lattice-board-timeline` at `a6fade0` ("mapSource:
refuse a row that is not valid, and one transaction entry for each id"). That branch has ADR
0029, 0030 and 0031 (proposed) and `mapSource` / `boardMove`, which the Types PRD changes.

- Patch 0001 also applies to `main` at `cd78b04` by itself.
- Patch 0004 does not apply to `main`: `packages/crdt/src/index.ts` on the board branch exports
  `MemoryDocCache`, and the patch context has it.

## Status

`Sheets WI-n` and `Types WI-n` are the work items of the two PRDs.

| #    | Patch                                                                              | PRD item            | State                                                   |
| ---- | ---------------------------------------------------------------------------------- | ------------------- | ------------------------------------------------------- |
| 0001 | DocEngine 2.0: `SharedList` and the `sheet` capability                             | Sheets WI-1         | **Written, verified**                                   |
| 0002 | PRD "Co-edited Document Types", its 6 mock-ups, ADR 0042, a line in `docs/plan.md` | Types DEC-3, DEC-4  | **Written, verified**                                   |
| 0003 | crdt-automerge: load the document again after a merged update                      | Found by Types WI-1 | **Written, verified.** Needs Joe's decision (see below) |
| 0004 | Records, a string rank and the tree read rule                                      | Types WI-1          | **Written, verified**                                   |
| 0005 | ADR 0043: sheets use a CRDT, not the op log (for sheets, in place of ADR 0010)     | Sheets DEC-1        | Needs Joe's decision                                    |
| 0006 | Kind registry (`createDoc`, `openDoc`), selection and view presence                | Types WI-2          | Can start now                                           |
| 0007 | `boardMove` with a string rank                                                     | Types WI-3          | Can start now                                           |
| 0008 | `@dovetail-ts/sheet`: `SheetDoc`, the FR-4 rules, the convergence test             | Sheets WI-2         | Blocked: A1, A2                                         |
| 0009 | `dovetail-django`: the full server                                                 | Sheets WI-12        | Blocked: A4, A5. Can run in parallel                    |
| 0010 | `YjsSheetCollab` for the Lattice sheet                                             | Sheets WI-3         | Blocked: A2 (Lattice), spike Sheets FW-1                |
| 0011 | `<Dovetail::Sheet>`, `SheetHarness`, Jig stories                                   | Sheets WI-4         | Waits for 0010                                          |
| 0012 | Offline sheets in IndexedDB                                                        | Sheets WI-5         | Waits for 0010                                          |
| 0013 | Sheet versions and cell comments                                                   | Sheets WI-6         | Waits for 0010                                          |
| 0014 | Activity events and notifications                                                  | Sheets WI-7         | Waits for 0013                                          |
| 0015 | Browser export: XLSX, CSV, PDF, the menu                                           | Sheets WI-8         | Blocked: A2                                             |
| 0016 | Browser XLSX import and the dialog                                                 | Sheets WI-9         | Waits for 0015                                          |
| 0017 | Node export and import endpoints                                                   | Sheets WI-10        | Waits for 0015, 0016                                    |
| 0018 | Rails export and import (y-rb, wasmtime)                                           | Sheets WI-11        | Blocked: A6                                             |
| 0019 | Django export and import (pycrdt, wasmtime)                                        | Sheets WI-13        | Waits for 0009, 0017                                    |
| 0020 | Socket.IO transport on Node and Django                                             | Sheets WI-14        | Blocked: A2. Spike Sheets FW-2 decides Rails            |
| 0021 | Outline component, harness, story                                                  | Types WI-4          | Waits for 0006                                          |
| 0022 | Code capability and the CodeMirror binding                                         | Types WI-5          | Blocked: A2                                             |
| 0023 | Slides                                                                             | Types WI-7          | Waits for 0006                                          |
| 0024 | Polls                                                                              | Types WI-8          | Waits for 0006                                          |
| 0025 | Forms on Formwright                                                                | Types WI-9          | Waits for 0006                                          |
| 0026 | Whiteboard on Spline                                                               | Types WI-6          | Blocked: Spline is not released (B1)                    |
| —    | Meridian Draw: change features by id (in the Meridian repo)                        | Types WI-10         | Can start now, outside this repo (B2)                   |
| 0027 | Map documents on Meridian                                                          | Types WI-11         | Waits for 0006 and Types WI-10                          |
| 0028 | Offline, versions and record comments for each kind                                | Types WI-12         | Waits for 0021–0025                                     |
| 0029 | Types guide, demo panes, latency and size benchmarks                               | Types WI-13         | Waits for 0028                                          |
| 0030 | Sheets guide, demo, migration page, 2.0 release                                    | Sheets WI-15        | Waits for all                                           |

## The written patches

All four are in `patches/`, made with `git format-patch` from one branch.

**0001 (Sheets WI-1).** As before: `EngineCapabilities.sheet`, `DocHandle.list(name)`,
`SharedList`, `ListDelta`. Yjs on `Y.Array`; Loro and Automerge throw
`CapabilityError(engine, 'sheet')`. Major changeset. One choice that the PRD does not state:
`SharedList.onChange((delta, origin) => …)` gives the Yjs delta, because Sheets WI-3 must turn
a remote row insert or delete into a Lattice op.

**0002 (docs).**

- `docs/prd/2026-12-07-co-edited-document-types/index.html`: the Types PRD, built with
  `skillsaw prd build`. `prd check` gives exit code 0. The PRD has 14 FR, 4 NFR, 13 work items,
  6 decisions and 4 future-work items.
- `ui/` of the PRD: 6 mock-ups made with `skillsaw design mockup`. `design check` gives `ok` for
  each one.
- `docs/adr/0042-record-documents.md`: Dovetail Markdown ADR format, status proposed.
- A row for 0042 in the ADR table of `docs/plan.md`.

**0003 (crdt-automerge).** The Types WI-1 convergence test found a bug. With
`@automerge/automerge` 3.5.0, after some merges of concurrent writes to one map key, the document
in memory kept an old value. Its heads and its saved changes had the new value.

How I found it, on the failing run:

- Two peers had equal state vectors but different values.
- `A.load(A.save(doc))` of the wrong peer gave the correct value. `A.clone(doc)` did not.
- A load after each `applyUpdate` makes the test pass. A load after each local `change` does
  not, so the problem is in the merge.

The patch loads the saved bytes after each merged update and keeps the actor id. **The cost is
O(size of the document) for each merged update.** I could not make a small repro with plain
Automerge: one key with concurrent sets and deletes on 4 peers, 300 runs, converged.

Joe must decide one of these:

- accept the load;
- find the cause and file it upstream;
- mark Automerge as not supported for records.

**0004 (Types WI-1).** In `packages/crdt/src/`:

- `rank.ts`: `rankBetween`, `compareRanks`. Base-62 digits, no dependency.
- `records.ts`: `records(handle, name)` with `put`, `patch`, `move`, `remove`, `get`, `all`,
  `children`, `parentOf`, `onChange`.

Tests in `packages/crdt/tests/`:

- `rank.test.ts`: 10,000 moves to one place give distinct, ordered ranks (FR-2), and bad input
  throws `RangeError`.
- A `records` block in `engine-suite.ts`, which runs on all three engines:
  - order, moves, patches and removes;
  - same place offline (FR-2), deleted parent and loop (FR-3);
  - a seeded convergence test of 100 runs on 2 to 5 peers (NFR-1);
  - a test that two offline writes of one map key keep one whole value.
- The PRD asks for fast-check. It is not in the lockfile (A2), so the test uses a small
  seeded generator. Change to fast-check when Joe approves it.
- Equal ranks after a merge have no rank between them. A record that goes between two equal
  ranks goes after both. A code comment says this.

**Checks (Node 22.23.5, pnpm 11.25.0).**

- `vitest run` on crdt, crdt-yjs, crdt-loro, crdt-automerge, tiptap and integrations, with all 4
  patches on `a6fade0`: 15 files, 178 tests passed.
- The new tests failed before the code was there.
- `tsc --build` and `tsc -p tsconfig.tools.json`: no errors.
- `eslint` and `prettier --check` on the changed packages: clean.
- `git am` of 0001–0004 on a clean `a6fade0` applies with no warning, and gives the same tree.

**Not run:**

- The full `pnpm gate`. `CLAUDE.md` asks for Node 24.
- A browser check of the PRD page and the mock-ups. Open them before review.

## Corrections to the earlier plan

- **ADR numbers.** Main has ADR 0029 to 0033 (0032 is each server, each transport, and 0033 is WebRTC), and #38 takes 0034 to 0041. Thus 0042 is the Types ADR, and the Sheets DEC-1 ADR is 0043.
- **Lattice is on npm.** `@ember-lattice/*` is published (the sheet package is 1.1.1).
  ADR 0010 says that it is not. Sheets WI-3 does not need Lattice source copied in. It needs the
  dependency approved (A2).
- **The real `SheetCollab`** (`ember-lattice` `packages/sheet/src/surface/surface.ts:48` at
  `a04c797`):
  - `peers`, `onPresence`, `onRemote(ops)`, `apply(ops): Promise<void>`;
  - `undo()` and `redo()` return `Promise<SheetWireOp[]>`;
  - `setPresence({ cursor, selection })` and `setEditing(cell)`.
  - Rules and validations (`addRule`, `addValidation`, …) are local ops and do not go on the
    wire.
  - 0010 implements this shape.

## Approvals that the repo needs

`CLAUDE.md`: do not edit shared files, and ask the maintainer for each new dependency.

- **A1. Root `tsconfig.json`.** 0008 adds `packages/sheet` and 0020 adds
  `packages/transport-socketio`. The Types patches add no package (Types DEC-5): they use
  `crdt`, subpaths of `integrations` and `ember`.
- **A2. New npm dependencies:**
  - `fast-check` (0004 later, 0008);
  - `@ember-lattice/*` and `@ironcalc/wasm-xlsx` (0008, 0010, 0015);
  - `socket.io-client` and `socket.io` as a direct dependency (0020);
  - `@codemirror/*` and `y-codemirror.next` (0022).

  Spline, Meridian and Formwright bindings type against local interfaces, as `lattice.ts` does.

- **A3. Subpath exports** in `packages/integrations/package.json` (`./spline`, `./meridian`,
  `./formwright`, `./codemirror`). This is a package file, not a shared file. Joe reviews it.
- **A4. A Python tree** for `dovetail-django`.
- **A5. CI** (`.github/workflows/`, `scripts/gate.mjs`): Django tests and conformance on
  Django and Socket.IO.
- **A6. Ruby gems** `y-rb` and `wasmtime`.

## Work outside this repo

- **B1. Spline** (`joegaudet/spline` at `8629787`): the README says "It is not released yet."
  0026 waits for a release.
- **B2. Meridian Draw** (`joegaudet/meridian` at `a02acc4`): `@features` "A new array replaces
  all features" (`packages/draw/src/draw.gts:25`). Types WI-10 changes it to add, update and
  remove by id, in the Meridian repo.
- **B3. Lattice:** the Sheets PRD puts the workbook writer in `@ember-lattice/export`.

## Open questions

| Question                                               | Owner, date                           | Blocks                  |
| ------------------------------------------------------ | ------------------------------------- | ----------------------- |
| Write ADR 0043 for Sheets DEC-1                        | Joe Gaudet, 2026-12-14                | 0005, then 0008         |
| Accept the Automerge load of 0003?                     | Joe Gaudet, before merge of 0003      | 0003, 0004 on Automerge |
| Does Rails get Socket.IO in 2.0? (Sheets FW-2)         | Joe Gaudet, 2026-12-14                | Scope of 0020           |
| PDF: embed a Unicode font, or state the WinAnsi limit? | Joe Gaudet, 2026-12-14                | 0015                    |
| Channel layer for Django: Redis or Postgres?           | Joe Gaudet, before Sheets WI-12       | 0009                    |
| Import limit: 20 MB and 200,000 cells?                 | Joe Gaudet, before Sheets WI-9        | 0016                    |
| Batch interval of remote recalculation (Sheets FW-1)   | Joe Gaudet, before Sheets WI-3        | 0010                    |
| Document size limit (Types NFR-4)                      | Joe Gaudet, before Types WI-13        | 0029                    |
| When is Spline released?                               | Joe Gaudet, before Types WI-6         | 0026                    |
| Does Meridian accept update by id?                     | Joe Gaudet, before Types WI-10        | 0027                    |
| Adoption metric, and demand for each kind              | Joe Gaudet, before Types PRD Approved | Status of the Types PRD |

## What each later patch contains

**Types patches (from the Types PRD):**

- **0006:**
  - `createDoc`, `openDoc` and `KindError`;
  - the `dovetail:meta` keys `kind` and `version`, also used by 0008;
  - the awareness fields `selection` and `view`, and `PresenceRing`.
- **0007:** `boardMove` writes `rankBetween` ranks. Number ranks sort first. A changelog line
  in ADR 0031.
- **0021:** `<Dovetail::Outline>` (tree roles; Tab and Shift+Tab; Alt+arrows) and
  `OutlineHarness` in `@dovetail-ts/test-support`. A story in `test-app/app/stories/ember/`.
  The axe audit.
- **0022:**
  - the `code` capability and `DocHandle.text(name)` on Yjs (`Y.Text`);
  - `CapabilityError` on Loro and Automerge;
  - `./codemirror` with remote cursors.
- **0023:** slide records and one Tiptap field `slide:<id>` for each slide. Follow the slide.
- **0024:**
  - the poll kind (`votes:<poll>`, one key for each user);
  - `<Dovetail::Poll>` and `PollHarness`;
  - "not a secure ballot" in the guide.
- **0025:** `./formwright` with `formAnswers` (the map `answers`) and field focus presence.
- **0026:** `./spline` with `splineSync`, and a JSON Canvas round trip.
- **0027:** `./meridian` with `drawSync` and the follow camera (controlled `@viewState` and
  `@onMove`).
- **0028:** reload tests with `NetworkSwitch` for each kind, a version restore, and threads on
  record ids.
- **0029:** a guide page for each kind, demo panes, and the NFR-2 and NFR-4 benchmarks.

**Sheets patches:** the same scope as in the earlier plan, with the changes below.

- 0005 is ADR 0043.
- 0008 also writes `kind: 'sheet'` with the 0006 registry.
- 0010 uses the real `SheetCollab` shape.
- In 0030, the release covers both PRDs: `2.0.0-beta.n` on `next`, then `2.0.0` on `latest`.

## How to apply

From a clean checkout of the board branch at `a6fade0` or later:

```bash
git checkout -b dovetail-2/doc-types feat/joe/tracker-wi28-lattice-board-timeline
```

```bash
git am /path/to/dovetail-2.0-plan/patches/*.patch
```

```bash
volta run --node 24.11.1 pnpm gate
```

If the branch moved and `git am` stops, run `git am --abort`. Then run
`git apply --3way <patch>` and fix the conflicts. After 0002, build the PRD index with the
project's own skillsaw config (see `README.md`).
