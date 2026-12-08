# Dovetail 2.0 and Inlay: start here

Date: 2026-12-07. Owner: Joe Gaudet. This folder has the plans for Dovetail 2.0 (co-edited
sheets and the engine features) and for Inlay (co-edited document kinds, in its own repo).

## Read in this order

1. [MASTER-PLAN.md](MASTER-PLAN.md): all the work. Dovetail items D1–D19, Inlay items I1–I15,
   upstream items U1–U4, the decisions G1–G12, the milestones and the risks.
2. [INLAY-PLAN.md](INLAY-PLAN.md): the Inlay track in detail. It changes some items of the
   master plan (see "Changes to the master plan" in it).
3. The PRDs:
   - [Co-edited Sheets](../prd/2026-12-07-crdt-sheets/index.md), with one file for each work
     item in `items/`. Dovetail owns all of it.
   - [Co-edited Document Types](../prd/2026-12-07-co-edited-document-types/index.html). It
     moves to Inlay in work item I2.
4. [HANDOFF.md](HANDOFF.md) and [PATCH-PLAN.md](PATCH-PLAN.md): the notes of the session that
   wrote patches 0001–0004, and the facts that it found.

## The state of this branch

This branch is `feat/joe/tracker-wi28-lattice-board-timeline` at `a6fade0`, plus the four
patches as commits, plus this folder and the Sheets PRD.

| Commit                                                        | Plan item        | State                                                                                                               |
| ------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------- |
| DocEngine 2.0: `SharedList` and the `sheet` capability        | D1 (Sheets WI-1) | Done. Gate on Node 24 not run yet.                                                                                  |
| PRD and ADR 0032: co-edited document types on records         | I2 and D2        | The PRD moves to Inlay. ADR 0032 becomes the short ADR "The document kinds live in Inlay" (D2).                     |
| crdt-automerge: load the document again after a merged update | D3 and I0        | Accepted (G1). It needs its own regression test in Dovetail (I0).                                                   |
| Records, a string rank and the tree read rule                 | I3               | The code and tests move to `@inlay-ts/core` and `@inlay-ts/conformance`. Remove them from Dovetail when I3 is done. |

## Decisions made on 2026-12-07

| #   | Decision                                                                                                                                                               |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G1  | Accept the Automerge reload. U1 (an upstream repro and report) is follow-up work.                                                                                      |
| G3  | The name is Inlay (`joegaudet/inlay`, `@inlay-ts/*`), with full scope. Inlay owns the Lattice board binding. Dovetail keeps `boardMove` and marks it deprecated later. |
| G5  | All new dependencies are approved: `fast-check`, `@ember-lattice/*`, `@codemirror/*` with `y-codemirror.next`, and `socket.io` with `socket.io-client` (for D18).      |

`@ironcalc/wasm-xlsx` (D6, D8, D13) is not approved yet. The other open decisions are G2, G4b,
G6–G14 in the two plans.

## Rules

Follow `CLAUDE.md` and `docs/agents.md`. In short: STE prose, test first, no suppressions, no
edit of a shared file without the maintainer, the gate with `volta run --node 24.11.1 pnpm gate`
before each commit, explicit paths, no push to `main`, no release.
