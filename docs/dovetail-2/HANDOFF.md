# Handoff: Dovetail 2.0 (sheets and document types) and the Inlay project

Date: 2026-12-07. Owner of the PRDs: Joe Gaudet. Status of all work: Draft, nothing pushed.

## Context

The work started from `Dovetail_knowledge_base.zip`, which contains the PRD "Co-edited Sheets". It
then grew to cover all co-edited document types:

- board
- outline
- code
- whiteboard
- slides
- poll
- form
- maps on Meridian

All work follows the skillsaw rules (`@skillsaw/cli` 0.6.0) and the Dovetail rules (`CLAUDE.md`,
`docs/agents.md`):

- ASD-STE100 prose.
- Test first.
- No suppressions.
- No edits to shared files.
- The maintainer approves each new dependency.

The latest request was to plan the document types as their own Workbench project. The suggested
name is **Inlay** (`@inlay-ts/*`, `joegaudet/inlay`). Nobody has accepted the name yet.

## Files

All durable files are in `/home/user/dovetail-sheets-plan/`.

| File                    | What it is                                                                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `dovetail-2.0-plan.zip` | The deliverable that was sent to the user                                                                                                        |
| `dovetail-2.0-plan/`    | The unzipped contents: `README.md`, `PLAN.md`, `patches/0001–0004`, and `preview/` (the PRD page, its mock-ups, ADR 0042, and the Mermaid asset) |
| `PLAN.md`               | The same plan as in the zip: 30 patches for both PRDs                                                                                            |
| `patches/0001-…patch`   | The first Sheets patch, from before. The same diff is in the zip                                                                                 |
| `knowledge-base/`       | A copy of the uploaded zip                                                                                                                       |
| `artifact/`             | The Sheets PRD files that were published as an artifact: https://claude.ai/artifact/CySh42WLac2o7AGu4FhPWj (private)                             |

These scratch clones will be lost when the session ends. Rebuild them from the patches.

- The scratchpad path is `/tmp/claude-0/s/649822207145/scratchpad/`.
- `repo/dovetail` is a clone of `joegaudet/dovetail`. Its dependencies are installed. Its
  branch `wi-types-1-records` is `main` plus 0001 and the records commits.
- `repo/wt-board` is a worktree of the board branch. Its branch `plan/doc-types` is `a6fade0`
  plus the four patches.
  - It also has a local `.skillsaw/` config that is not shipped.
  - It also has a copy of the Sheets PRD, which is there only for the link check.
- `repo/meridian`, `repo/spline`, `repo/ember-formwright` and `repo/ember-lattice` are clones,
  for reference.
- `sscli/` holds the installed skillsaw CLI.

## The patch series (written and tested)

The base is `feat/joe/tracker-wi28-lattice-board-timeline` at `a6fade0`. Patch 0004 does not
apply to `main`.

| #    | Patch                                                                                                                           | State                          |
| ---- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| 0001 | DocEngine 2.0: `SharedList`, `ListDelta`, the `sheet` capability (Yjs only), major changeset                                    | Done                           |
| 0002 | The PRD "Co-edited Document Types" with 6 mock-ups, ADR 0042 (`docs/adr/0042-record-documents.md`), and a row in `docs/plan.md` | Done                           |
| 0003 | crdt-automerge: after each merged update, run `A.load(A.save(doc), { actor })`                                                  | Done. **Needs Joe's decision** |
| 0004 | `@dovetail-ts/crdt`: `rankBetween`, `compareRanks` and `records()`, with the tree read rule                                     | Done                           |

These checks were run with Node 22.23.5:

- `vitest` passed 178 of 178 tests in crdt, crdt-yjs, crdt-loro, crdt-automerge, tiptap and
  integrations.
- `tsc --build` and `tsc -p tsconfig.tools.json` were clean.
- ESLint and Prettier were clean.
- `git am` applied all four patches to a clean `a6fade0` with no warning.
- `skillsaw prd check`, `design check` (all 6 mock-ups) and `prose check` (ADR 0042) all passed.

These checks were **not run**:

- the full `pnpm gate`, which needs Node 24;
- a browser check of the PRD page and the mock-ups. A Playwright check was refused earlier in the
  session.

## Facts found in this session

- **The Automerge 3.5.0 bug (patch 0003).** The records convergence test found it.
  - Two peers had equal heads but different values for one map key.
  - `A.load(A.save(doc))` gave the correct value. `A.clone(doc)` did not.
  - A reload after each `applyUpdate` fixed it. A reload after each local `change` did not.
  - There is no small repro in plain Automerge: one key, 4 peers and 300 runs gave no failure.
  - The fix costs O(size of the document) for each merged update.
  - Joe must choose one of these: accept the fix, find the cause and report it upstream, or drop
    record support on Automerge.
- **Equal ranks.** Two peers can write the same rank, and no rank exists between equal ranks. A
  record that goes between two equal ranks goes after both. A comment in `records.ts` says this.
- **Lattice is on npm.** `@ember-lattice/sheet` is 1.1.1, but ADR 0010 says that Lattice is not
  on npm.
  - The real `SheetCollab` is in `ember-lattice` `packages/sheet/src/surface/surface.ts:48`, at
    `a04c797`.
  - Its `undo()` and `redo()` return `Promise<SheetWireOp[]>`.
  - Rules and validations are local only.
- **ADR numbers.** Main has ADR 0029 to 0033 (0032 is each server, each transport, and 0033 is WebRTC), and #38 takes 0034 to 0041. Thus 0042 is the Types ADR, and the Sheets DEC-1 ADR is 0043.
- **Spline** (`8629787`): "It is not released yet." This blocks the whiteboard (Types WI-6).
- **Meridian Draw** (`a02acc4`, `packages/draw/src/draw.gts:25`): "A new array replaces all
  features." Types WI-10 is an upstream change to add, update and remove features by id.
- **Prior-art pages.** These GitHub pages were opened and quoted on 2026-12-07:
  - y-codemirror.next
  - Excalidraw
  - JSON Canvas
  - MapLibre
  - Terra Draw

  The session could not reach w3.org, so the PRD cites no WCAG page.

- **ADR format.** `skillsaw adr new` ignores Dovetail's Markdown ADRs and numbers from 0001. For
  that reason ADR 0042 is Dovetail Markdown, with a link under _Related_, and there is no
  `p.adr` link.
- **Name clash.** Lattice already has a package named `marquetry`, so do not use that name. Nobody
  has checked npm or the full list of `joegaudet` repos for `inlay`.

## Open decisions (all for Joe Gaudet)

1. Accept the Automerge reload in patch 0003?
2. Write ADR 0043 (Sheets DEC-1: a CRDT, not the op log). The PRD date is 2026-12-14.
3. Approve these dependencies:
   - fast-check
   - `@ember-lattice/*`
   - `@ironcalc/wasm-xlsx`
   - socket.io and socket.io-client
   - `@codemirror/*` and y-codemirror.next
4. Approve the shared-file edits:
   - root `tsconfig.json`
   - CI and `scripts/`
   - a Python tree
   - the Ruby gems `y-rb` and `wasmtime`
5. Choose the Inlay name and scope. Decide if Inlay owns the Lattice board binding.
   - The recommendation is yes: Dovetail keeps `boardMove` with the number rank, and marks it
     deprecated later.
6. Create `joegaudet/inlay`. The account that is connected here sees only `tiluu` and `Fable-Home`.
7. The remaining questions from the PRDs:
   - Socket.IO on Rails
   - the PDF font
   - the Django channel layer
   - the import limits
   - the FW-1 batch interval
   - the document size limit
   - the Spline release date
   - Meridian's acceptance of update by id
   - the adoption metric

## The Inlay plan (proposed, not started)

**Dovetail keeps the engine layer:**

- 0001;
- the Automerge fix (0003);
- the `code` capability and `DocHandle.text`;
- Sheets.

ADR 0042 changes to a short ADR: "The document kinds live in Inlay."

**Inlay gets the rest:**

- records, rank and the tree rule (the code of 0004);
- the kind registry and presence;
- the Lattice, Spline, Meridian, Formwright and CodeMirror bindings;
- `Outline`, `Poll`, `PresenceRing` and the harnesses;
- the Types PRD and the record ADR, which becomes Inlay ADR 0001.

**Coupling.** `@inlay-ts/core` types its map structurally (`get`, `set`, `delete`, `entries`,
`onChange`), as `packages/integrations/src/lattice.ts` does. It has no runtime dependency.
`@inlay-ts/conformance` uses the three Dovetail engines as dev dependencies to run the
convergence test.

**Repo layout.** It is the same as Meridian and Spline:

- pnpm monorepo
- `CLAUDE.md`
- `release-kit.json`
- `workbench-footer.json`
- `.skillsaw/config.json`
- `docs/adr`, `docs/prd` and `docs/site`
- `docs-app`
- `test-app` with Jig stories

The packages are:

- `core`
- `conformance`
- `ember`
- `test-support`
- `lattice`
- `spline`
- `meridian`
- `formwright`
- `codemirror`

**Inlay series:**

1. The scaffold.
2. Move the PRD and ADR 0001.
3. Records, with tests.
4. The kind registry and presence.
5. Types WI-3 to WI-13, with the same blockers as before.

**PRD updates:** the current-state citations become cross-repo links, DEC-5 changes to "a
separate repo", and a changelog row records the move.

## Next steps

1. Get answers to decisions 1, 3 and 5.
2. If Inlay is accepted:
   - build the Inlay scaffold zip;
   - move the code and tests of 0004, and run them again;
   - rewrite 0002 for Dovetail as the short ADR;
   - update the Types PRD, then run `prd build` and `prd check` until exit code 0.
3. Before merge, run `volta run --node 24.11.1 pnpm gate` on the Dovetail series, and open the
   PRD page and mock-ups in a browser.
4. Do not push or commit for the user. Commits end with the `Co-Authored-By` lines. Stage
   explicit paths.
