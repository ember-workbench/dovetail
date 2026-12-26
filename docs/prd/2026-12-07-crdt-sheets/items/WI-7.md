# Co-edited Sheets

Product requirements

Dovetail 2.0 adds spreadsheets that many users edit at the same time, online or offline, as a CRDT document next to the Tiptap document. Users export a sheet as XLSX, CSV or PDF, and import XLSX. Export and import work in the browser and on the Node, Rails and new Django servers.

- **Status:** Draft
- **Owner:** Joe Gaudet
- **Created:** 2026-12-07
- **Updated:** 2026-12-07
- **One-pager:** None
- **Related:** None

> The context of WI-7: the item, the items that it waits for, the requirements that it covers and each part of the PRD that cites them, the endpoints, the data and the diagrams of the items that it waits for, and the rollout. The last section tells what is not in this text.

## Summary

Today Dovetail co-edits only Tiptap documents. A sheet can be shared only through the Lattice op log bridge. That bridge needs a Node server that orders each op, loses offline edits on a reload, and has no workbook export. Dovetail 2.0 stores a sheet as a CRDT document on the `DocEngine` interface, with Yjs first. The Lattice `LatticeSheet` surface shows it through a new `SheetCollab`. The sheet gets the co-edit features of documents: presence, offline merge, per-user undo, versions, comments and activity. It adds workbook export and XLSX import in the browser and on three servers, a new Django server, and a Socket.IO transport as a fallback. The PRD has 17 functional and 5 non-functional requirements in 15 work items. The part with the most risk is convergence: rows, columns, merges and formulas that users edit offline at the same time (FR-3, FR-4, NFR-1).

## Glossary

- **Sheet document:** One CRDT document that holds a workbook: the sheets, the order of rows and columns, the cell inputs, merges, names and styles (`SheetDoc` in `@dovetail-ts/sheet`).
- **Cell input:** The text that a user types in a cell: a value or a formula in the stored ID form of Lattice. Only inputs are in the CRDT.
- **Computed value:** The result that IronCalc calculates from the inputs. Each client calculates it, and it is never stored in the CRDT.
- **Row ID and column ID:** A random ID that names a row or a column for its full life. A formula refers to IDs, so a reference stays the same after an insert.
- **Converge:** All clients that got the same updates show the same inputs, structure and computed values, in any order of delivery.
- **Op log bridge:** The bridge of Dovetail ADR 0010 that carries the server-ordered Lattice op log on a Dovetail connection. This PRD does not change it.

## Work item

### WI-7 Activity events and notifications for sheets

Grouped edit events in the activity feed, and a notification for a user that a comment names.

- **Covers:** [`FR-10`](#FR-10)
- **Depends on:** [`WI-6`](#WI-6)
- **Estimate:** 3 pts
- **Team:** Client
- **Issue:** No issue yet

## Depends on

### WI-6 Versions and cell comments for sheets

Versions of the sheet roots, and threads anchored on IDs that move with rows and show as detached after a delete.

- **Covers:** [`FR-8`](#FR-8) [`FR-9`](#FR-9)
- **Depends on:** [`WI-3`](#WI-3)
- **Estimate:** 5 pts
- **Team:** Client
- **Issue:** No issue yet

## Requirements

### FR-10 Activity and notifications

Edits and comments of a sheet send activity events, grouped by actor and verb. A comment that names a user sends a notification to that user's room.

- **Given** Ana edits 12 cells in one minute  
  **When** Ben opens the activity feed of the sheet  
  **Then** it shows one item "Ana edited 12 cells"

## Data model and API changes

**Diagram: Data model**

_Current:_

```mermaid
erDiagram
  DOC_UPDATE }o--|| DOC : stores
  DOC ||--o{ THREAD : has
  DOC ||--o{ VERSION : has
  DOC_UPDATE { string room string doc string update }
  DOC { string content_root }
  THREAD { string id json anchor }
  VERSION { string id string name string createdAt }
```

_Proposed:_

```mermaid
erDiagram
  DOC_UPDATE }o--|| DOC : stores
  DOC ||--o{ THREAD : has
  DOC ||--o{ VERSION : has
  DOC ||--o{ SHEET : has
  SHEET ||--|{ ROW_ORDER : orders
  SHEET ||--|{ COL_ORDER : orders
  SHEET ||--o{ CELL : has
  SHEET ||--o{ MERGE : has
  DOC ||--o{ NAMED_RANGE : has
  DOC ||--o{ CELL_STYLE : has
  DOC_UPDATE { string room string doc string update }
  DOC { string content_root string kind }
  THREAD { string id json anchor }
  VERSION { string id string name string createdAt }
  SHEET { string id string name int frozenRows int frozenCols }
  ROW_ORDER { string rowId int height }
  COL_ORDER { string colId int width }
  CELL { string key string input string styleId string note }
  MERGE { string id string from string to }
  NAMED_RANGE { string name string ref }
  CELL_STYLE { string id json style }
```

Elements of the diagram:

- **Stored update** (`DOC_UPDATE`): No change.

  The server stores each update as base64 for a room and a document. It does not read them for the relay.

  Paths: `packages/server/src/stores.ts:6`

- **CRDT document** (`DOC`): Gets the kind field.

  The map dovetail:meta gets kind: 'tiptap' or 'sheet', so a server export refuses a document that is not a sheet.

  Why: A server must know if a stored document is a sheet before it reads it as one.

  Requirements: FR-1, FR-13

- **Comment thread** (`THREAD`): Gets a cell anchor.

  In dovetail:threads. A sheet thread has the anchor {sheet, row, col} of IDs in place of a relative position.

  Requirements: FR-9

- **Version** (`VERSION`): No change in shape.

  In dovetail:versions. For a sheet, the copy holds the sheet roots.

  Requirements: FR-8

- **Sheet (new)** (`SHEET`): One tab of the workbook.

  The list sheets gives the order. The map sheet:\<id> has the name and the frozen panes.

  Why: A workbook has many sheets, and the order of tabs must merge.

  Requirements: FR-1, FR-3

- **Row order (new)** (`ROW_ORDER`): The list rows:\<sheet> of row IDs.

  A SharedList. Insert and delete merge. A deleted ID leaves the list and refs to it show #REF!.

  Why: Positions change on each insert, so formulas and cells must use IDs, and the order must be a CRDT list.

  Requirements: FR-3

- **Column order (new)** (`COL_ORDER`): The list cols:\<sheet> of column IDs.

  The same rules as the row order.

  Why: Columns move and merge as rows do.

  Requirements: FR-3

- **Cell (new)** (`CELL`): The map cells:\<sheet>, one key for each cell with content.

  The key is rowId and colId with a NUL between them. The value has the input, the style ID and the note. Computed values are not stored.

  Why: One key for each cell lets two writes to different cells both stay, and the last write to one cell win.

  Requirements: FR-1, FR-2, FR-4

- **Merge (new)** (`MERGE`): The map merges:\<sheet>.

  Each merge has an ID and two corner cell refs. FR-4 resolves overlaps when the document is read.

  Why: Two users can merge cells offline, so each merge needs its own key.

  Requirements: FR-4

- **Named range (new)** (`NAMED_RANGE`): The map names.

  A name and its ref in the ID form, or a LAMBDA formula.

  Why: IronCalc reads defined names, and they must sync with the cells.

  Requirements: FR-1, FR-11

- **Cell style (new)** (`CELL_STYLE`): The map styles.

  Each style has an ID. A cell refers to a style ID, so one style change does not write each cell.

  Why: Export must keep number formats and fonts, and a shared table keeps the document small.

  Requirements: FR-11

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

- **Requirements:** FR-1 A sheet is a CRDT document on DocEngine; FR-2 Live co-edit in LatticeSheet; FR-3 Rows, columns and sheets change at the same time; FR-4 Fixed rules for states that two edits make together; FR-5 Presence on cells; FR-6 Offline edits stay after a reload; FR-7 Per-user undo; FR-8 Version history of a sheet; FR-9 Cell comments; FR-11 XLSX export with formulas; FR-12 CSV and PDF export; FR-13 Export on the server; FR-14 XLSX import; FR-15 A Django server; FR-16 A Socket.IO transport as a fallback; FR-17 Sheets on Rails; NFR-1 Convergence; NFR-2 Edit latency; NFR-3 Recalculation limit; NFR-4 XLSX round trip; NFR-5 Accessibility
- **Decisions:** DEC-1 Which sync model do sheets use?; DEC-2 How do sheets ship?; DEC-3 Where does the sheet code go?; DEC-4 How are cells stored in the CRDT?; DEC-5 How does a Rails or Django server read a sheet document?; DEC-6 How does the Django server carry live messages?; DEC-7 Where do conflicts resolve?
- **Items:** WI-1, WI-2, WI-3, WI-4, WI-5, WI-8, WI-9, WI-10, WI-11, WI-12, WI-13, WI-14, WI-15, FW-1, FW-2, FW-3, FW-4
- **Sections:** Problem and context; Goals and non-goals; Customers; Internal stakeholders; Users and scenarios; Current state; Proposed state; User interface and prior art; Security and permissions; Observability and success metrics; Future work and research; Alternatives considered; Interview record; Changelog

The full PRD: the file `index.md` of the folder of the PRD.
