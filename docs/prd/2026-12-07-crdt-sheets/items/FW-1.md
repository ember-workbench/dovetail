# Co-edited Sheets

Product requirements

Dovetail 2.0 adds spreadsheets that many users edit at the same time, online or offline, as a CRDT document next to the Tiptap document. Users export a sheet as XLSX, CSV or PDF, and import XLSX. Export and import work in the browser and on the Node, Rails and new Django servers.

- **Status:** Draft
- **Owner:** Joe Gaudet
- **Created:** 2026-12-07
- **Updated:** 2026-12-07
- **One-pager:** None
- **Related:** None

> The context of FW-1: the item, the items that it waits for, the requirements that it covers and each part of the PRD that cites them, the endpoints, the data and the diagrams of the items that it waits for, and the rollout. The last section tells what is not in this text.

## Summary

Today Dovetail co-edits only Tiptap documents. A sheet can be shared only through the Lattice op log bridge. That bridge needs a Node server that orders each op, loses offline edits on a reload, and has no workbook export. Dovetail 2.0 stores a sheet as a CRDT document on the `DocEngine` interface, with Yjs first. The Lattice `LatticeSheet` surface shows it through a new `SheetCollab`. The sheet gets the co-edit features of documents: presence, offline merge, per-user undo, versions, comments and activity. It adds workbook export and XLSX import in the browser and on three servers, a new Django server, and a Socket.IO transport as a fallback. The PRD has 17 functional and 5 non-functional requirements in 15 work items. The part with the most risk is convergence: rows, columns, merges and formulas that users edit offline at the same time (FR-3, FR-4, NFR-1).

## Glossary

- **Sheet document:** One CRDT document that holds a workbook: the sheets, the order of rows and columns, the cell inputs, merges, names and styles (`SheetDoc` in `@dovetail-ts/sheet`).
- **Cell input:** The text that a user types in a cell: a value or a formula in the stored ID form of Lattice. Only inputs are in the CRDT.
- **Computed value:** The result that IronCalc calculates from the inputs. Each client calculates it, and it is never stored in the CRDT.
- **Row ID and column ID:** A random ID that names a row or a column for its full life. A formula refers to IDs, so a reference stays the same after an insert.
- **Converge:** All clients that got the same updates show the same inputs, structure and computed values, in any order of delivery.
- **Op log bridge:** The bridge of Dovetail ADR 0010 that carries the server-ordered Lattice op log on a Dovetail connection. This PRD does not change it.

## Future item

### FW-1 How often can remote updates recalculate?

Measure the 10,000-formula sheet with remote edits at 1, 10 and 50 edits a second, and batches of one frame, 100 ms and 250 ms.

**Decides:** the batch interval of `YjsSheetCollab`, before WI-3. Joe Gaudet decides.

- **Kind:** Spike
- **Time box:** 3d
- **Covers:** [`NFR-3`](#NFR-3)
- **After:** None

## Requirements

### NFR-3 Recalculation limit

IronCalc 0.9.1 calculates each formula on each edit (Lattice ADR 0006). The surface watches the viewport only. Remote updates in one animation frame make one recalculation.

- **Given** a sheet with 10,000 formula cells  
  **When** a remote edit arrives  
  **Then** the worker gives the changes in 300 ms or less  
  **And** the page thread stalls for less than 50 ms

## Data model and API changes

**Diagram: Frontend classes**

_Current:_

```mermaid
classDiagram
  class YjsDocHandle {
    +map(name) SharedMap
    +undoScope(origin) UndoScope
    +versions DocVersions
  }
  class LatticeSheet {
    +collab SheetCollab
  }
  class LatticeBridge {
    +send(message)
    +attach(session)
  }
  LatticeSheet --> LatticeBridge
```

_Proposed:_

```mermaid
classDiagram
  class YjsDocHandle {
    +map(name) SharedMap
    +list(name) SharedList
    +undoScope(origin) UndoScope
    +versions DocVersions
  }
  class LatticeSheet {
    +collab SheetCollab
  }
  class LatticeBridge {
    +send(message)
    +attach(session)
  }
  class SheetDoc {
    +sheets() string[]
    +rows(sheet) SharedList
    +cells(sheet) SharedMap
    +read() SheetInputs
  }
  class YjsSheetCollab {
    +peers SheetPeer[]
    +apply(ops)
    +undo()
    +redo()
    +setPresence(state)
  }
  class DovetailSheet {
    +session
    +onExport(format)
    +onImport(file)
  }
  class SocketIoTransport {
    +send(message)
    +onMessage(listener)
  }
  LatticeSheet ..> LatticeBridge
  DovetailSheet --> LatticeSheet
  LatticeSheet --> YjsSheetCollab
  YjsSheetCollab --> SheetDoc
  SheetDoc --> YjsDocHandle
```

Elements of the diagram:

- **YjsDocHandle**: Gets list(name).

  list wraps a Y.Array of JSON values, with origins for undo.

  Why: Row and column order must merge as an ordered list.

  Requirements: FR-1

  Paths: `packages/crdt-yjs/src/index.ts:28`

- **LatticeSheet**: No change in Lattice.

  It takes any SheetCollab.

- **LatticeBridge**: No change.

  It stays for the op log of ADR 0010.

  Paths: `packages/integrations/src/lattice.ts:210`

- **SheetDoc (new)** (`SheetDoc`): The sheet schema.

  It reads and writes sheets, rows, columns, cells, merges, names and styles, and applies the FR-4 rules.

  Why: One schema for the client and the three server readers.

  Requirements: FR-1, FR-3, FR-4

- **YjsSheetCollab (new)** (`YjsSheetCollab`): SheetCollab on a SheetDoc.

  It turns local ops into CRDT writes and remote changes into WorkbookOps, and batches remote changes in one animation frame.

  Why: LatticeSheet needs a SheetCollab, and the op log session is not a CRDT.

  Requirements: FR-2, FR-5, FR-7, NFR-3

- **Dovetail::Sheet (new)** (`DovetailSheet`): The component.

  LatticeSheet with the avatar stack, presence outlines, the connection badge, the export menu and the import dialog. It has a SheetHarness and Jig stories.

  Why: Hosts need one component, as Dovetail::Editor is for documents.

  Requirements: FR-2, FR-5, FR-11, FR-14, NFR-5

- **SocketIoTransport (new)** (`SocketIoTransport`): The fallback transport.

  In @dovetail-ts/transport-socketio. It implements Transport.

  Why: Some networks stop WebSocket and SSE.

  Requirements: FR-16

## Rollout and migration

Sheets ship in Dovetail 2.0, a major release, because the `DocEngine` interface gets `list` and `sheet`. The protocol stays version 1. The order: the packages go to npm with the `next` tag as `2.0.0-beta.n`, the gems and `dovetail-django` as pre-releases. The guide gets a migration page for engine authors. After the gate and the demo pass on all servers, `2.0.0` goes to `latest`.

No data migration: sheets are new documents. To go back, a host stays on 1.x; a 1.x client cannot open a sheet document, and its Tiptap documents still work with 2.0 servers.

## Risks

| Risk                                                                              | Likelihood | Impact | Mitigation                                                                                      |
| --------------------------------------------------------------------------------- | ---------- | ------ | ----------------------------------------------------------------------------------------------- |
| A combination of structure edits has no rule that converges.                      | Medium     | High   | The fast-check test (NFR-1) runs first in WI-2, before the UI work.                             |
| Each client recalculates on each remote update, and a busy sheet blocks the page. | Medium     | High   | The viewport watch, batches of one frame, and FW-1 before WI-3.                                 |
| y-rb or pycrdt reads the document in a different way than yjs.                    | Low        | High   | One shared fixture of updates; each server test compares its inputs with Node.                  |
| The Django server and Socket.IO make the release late.                            | High       | Medium | WI-12 starts at once, in parallel with the client work. FW-2 decides Rails early.               |
| PDF export shows `?` for letters outside WinAnsi (CJK, Cyrillic, Arabic).         | High       | Medium | An embedded Unicode font with `@pdf-lib/fontkit`, or a clear note in the guide (open question). |
| Engine authors do not see the 2.0 change.                                         | Low        | Medium | A beta on `next`, the migration page and a changeset note.                                      |

## Open questions

- DEC-1 replaces the choice of Dovetail ADR 0010 for sheets. Write the ADR with the `adr` skill before WI-2. Joe Gaudet, by 2026-12-14.
- Rails has no maintained Socket.IO server that we know (FW-2). Does Rails get Socket.IO in 2.0? Joe Gaudet, by 2026-12-14.
- Does PDF export embed a Unicode font, or does the guide state the WinAnsi limit? Joe Gaudet, by 2026-12-14.
- Which channel layer does `dovetail-django` need: Redis, or Postgres to match the bus? Joe Gaudet, before WI-12.
- Is 20 MB and 200,000 cells the right import limit? Joe Gaudet, before WI-9.

## Not in this text

- **Requirements:** FR-1 A sheet is a CRDT document on DocEngine; FR-2 Live co-edit in LatticeSheet; FR-3 Rows, columns and sheets change at the same time; FR-4 Fixed rules for states that two edits make together; FR-5 Presence on cells; FR-6 Offline edits stay after a reload; FR-7 Per-user undo; FR-8 Version history of a sheet; FR-9 Cell comments; FR-10 Activity and notifications; FR-11 XLSX export with formulas; FR-12 CSV and PDF export; FR-13 Export on the server; FR-14 XLSX import; FR-15 A Django server; FR-16 A Socket.IO transport as a fallback; FR-17 Sheets on Rails; NFR-1 Convergence; NFR-2 Edit latency; NFR-4 XLSX round trip; NFR-5 Accessibility
- **Decisions:** DEC-1 Which sync model do sheets use?; DEC-2 How do sheets ship?; DEC-3 Where does the sheet code go?; DEC-4 How are cells stored in the CRDT?; DEC-5 How does a Rails or Django server read a sheet document?; DEC-6 How does the Django server carry live messages?; DEC-7 Where do conflicts resolve?
- **Items:** WI-1, WI-2, WI-3, WI-4, WI-5, WI-6, WI-7, WI-8, WI-9, WI-10, WI-11, WI-12, WI-13, WI-14, WI-15, FW-2, FW-3, FW-4
- **Sections:** Problem and context; Goals and non-goals; Customers; Internal stakeholders; Users and scenarios; Current state; Proposed state; User interface and prior art; Security and permissions; Observability and success metrics; Work items; Alternatives considered; Interview record; Changelog

The full PRD: the file `index.md` of the folder of the PRD.
