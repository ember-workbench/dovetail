# 0032: Document kinds on records with a string rank

Status: proposed (2026-12-07)

## Context

The PRD "Co-edited Document Types" (`docs/prd/2026-12-07-co-edited-document-types/`) adds board,
outline, code, whiteboard, slides, poll, form and map documents. Each kind except code needs an
ordered collection, and the outline needs a tree. Of the three engines, only Loro has a movable
list and a tree (`LoroMovableList`, `LoroTree`). Yjs, the reference engine, and Automerge do not.
`DocHandle.map` is on each engine (`packages/crdt/src/engine.ts:79`). ADR 0031 orders the cards
of a board with a number rank, and names a string rank as the alternative.

## Decisions

- A record is a JSON object with an `id`, a `rank` and an optional `parent`, in one value of a
  shared map. The key is the id. `records(handle, name)` of `@dovetail-ts/crdt` reads and
  writes them. It uses only `SharedMap`, so it works on Yjs, Loro and Automerge.
- The rank is a string (a fractional index). `rankBetween(before, after)` gives a rank between
  two ranks. Records with the same parent sort by rank, then by id, so each peer has the same
  order when two peers pick the same rank.
- A client reads the tree with one fixed rule: a record whose parent is deleted shows under the
  root, and in a parent loop the record with the smallest id shows under the root. The rule is on
  read; no client writes a fix.
- `boardMove` of the Lattice entry writes a string rank. A row with a number rank sorts before
  the string ranks of its lane. This replaces the rank part of ADR 0031.
- The kind of a document is the key `kind` of the map `dovetail:meta`. `createDoc` writes it and
  `openDoc` checks it. The sheets PRD uses the same map.
- Code needs character merge, so it uses plain text from the engine: the capability `code` and
  `DocHandle.text(name)`. Yjs has it; Loro and Automerge throw `CapabilityError`.

## Alternatives

- **Native movable lists and trees.** Loro only. A spike (FW-1 of the PRD) measures them on Loro.
- **The `SharedList` of the sheets PRD.** Yjs only, and a move is a delete and an insert, so two
  concurrent moves of one item make two copies.
- **One map key for each field of a record.** The same reasons as in ADR 0031. A spike (FW-2 of
  the PRD) counts the lost edits.
- **A number rank.** It runs out after about 50 moves to one place.

## Consequences

- Each record is one value, and the last write wins. Two people who change two fields of one
  record at the same time keep only one of the two changes.
- A record never disappears because of a concurrent move and delete: it shows under the root.
- Rank strings get longer with many moves to one place. The size benchmark of the PRD records it.
- `EngineCapabilities` gets `code`, which is a major change, in the same 2.0 release as `sheet`.
