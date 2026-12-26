# Co-edited Sheets

Product requirements

Dovetail 2.0 adds spreadsheets that many users edit at the same time, online or offline, as a CRDT document next to the Tiptap document. Users export a sheet as XLSX, CSV or PDF, and import XLSX. Export and import work in the browser and on the Node, Rails and new Django servers.

- **Status:** Draft
- **Owner:** Joe Gaudet
- **Created:** 2026-12-07
- **Updated:** 2026-12-07
- **One-pager:** None
- **Related:** None

> The context of WI-3: the item, the items that it waits for, the requirements that it covers and each part of the PRD that cites them, the endpoints, the data and the diagrams of the items that it waits for, and the rollout. The last section tells what is not in this text.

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

### WI-3 YjsSheetCollab for LatticeSheet

`apply`, `onRemote`, `undo`, `redo` and presence on the awareness, with batched remote changes. The 10,000-formula benchmark passes.

- **Covers:** [`FR-2`](#FR-2) [`FR-5`](#FR-5) [`FR-7`](#FR-7) [`NFR-3`](#NFR-3)
- **Depends on:** [`WI-2`](#WI-2)
- **Estimate:** 8 pts
- **Team:** Client
- **Issue:** No issue yet

## Depends on

### WI-2 The sheet schema and SheetDoc, with the convergence test

The new package `@dovetail-ts/sheet`, the schema of the data model and the FR-4 rules. A written schema in `docs/sheet-schema.md`, and the fast-check test with 10 clients and 100 runs.

- **Covers:** [`FR-1`](#FR-1) [`FR-3`](#FR-3) [`FR-4`](#FR-4) [`NFR-1`](#NFR-1)
- **Depends on:** [`WI-1`](#WI-1)
- **Estimate:** 8 pts
- **Team:** Client
- **Issue:** No issue yet

## [To-be] Proposed state

**Diagram: Sheets join the document path**

_Current:_

```mermaid
flowchart LR
  ED[Tiptap editor] --> DV[createDovetail]
  DV --> DH[DocHandle on Yjs]
  DH --> CN[Connection]
  LS[LatticeSheet] --> LB[latticeBridge]
  LB --> CN
  CN --> SV[Node server or Rails gems]
  SV --> DP[(DocPersistence)]
  SV --> OL[createDocServer op log]
```

_Proposed:_

```mermaid
flowchart LR
  ED[Tiptap editor] --> DV[createDovetail]
  DV --> DH[DocHandle on Yjs]:::changed
  LS[LatticeSheet] --> SC[YjsSheetCollab]:::added
  SC --> SD[SheetDoc]:::added
  SD --> DH
  DH --> CN[Connection]:::changed
  LS -.-> LB[latticeBridge]
  LB -.-> CN
  CN --> SV[Node server or Rails gems]:::changed
  CN --> DJ[Django server]:::added
  SV --> DP[(DocPersistence)]
  DJ --> DP
  SV -.-> OL[createDocServer op log]
  SV --> EX[Sheet export and import]:::added
  DJ --> EX
  EX --> DP
```

Elements of the diagram:

- **Tiptap editor** (`ED`): No change.

  Documents work as before. The 2.0 interface change of DocHandle does not change the editor API.

- **createDovetail** (`DV`): No change.

  It keeps its options and checks the tiptap capability as before.

- **DocHandle on Yjs** (`DH`): Gets ordered lists and a sheet capability.

  DocHandle.list(name) gives a SharedList of JSON values. EngineCapabilities gets sheet. Loro and Automerge report sheet: false in 2.0.

  Requirements: FR-1

  Paths: `packages/crdt/src/engine.ts:62`, `packages/crdt/src/engine.ts:15`

- **LatticeSheet** (`LS`): No change in Lattice.

  It gets YjsSheetCollab in @collab. Its formula bar, tabs, frozen panes and fill handle stay the same.

- **YjsSheetCollab (new)** (`SC`): A SheetCollab on a sheet document.

  apply writes ops to the CRDT. A remote change becomes WorkbookOps for the model and onRemote. undo and redo use the per-user undo scope. Presence uses the document awareness.

  Requirements: FR-2, FR-5, FR-7

- **SheetDoc (new)** (`SD`): The sheet schema on maps and lists.

  Sheets, row and column order, cell inputs, merges, names and styles. It applies the conflict rules of FR-4 when it reads the state.

  Requirements: FR-1, FR-3, FR-4

- **Connection** (`CN`): Gets the Socket.IO transport.

  @dovetail-ts/transport-socketio is a fallback for networks that stop WebSocket and SSE. The protocol stays version 1.

  Requirements: FR-16

- **latticeBridge** (`LB`): No change.

  The op log bridge of ADR 0010 stays for hosts that want a server-ordered log. The dotted lines show that sheets of this PRD do not use it.

- **Node server or Rails gems** (`SV`): Get export and import endpoints and Socket.IO on Node.

  The relay does not change. New endpoints read the stored document for export and import.

  Requirements: FR-13, FR-14, FR-17

- **Django server (new)** (`DJ`): The full Dovetail server for Django.

  Protocol, rooms, doc relay, awareness, store feed, notifications, Postgres stores and the bus. Channels WebSocket, an ASGI SSE view and Socket.IO. It passes the conformance suite.

  Requirements: FR-15, FR-16

- **DocPersistence** (`DP`): No change in the interface.

  A sheet document is stored as updates, as each document is. Django gets its own Postgres implementation.

- **createDocServer op log** (`OL`): No change.

  It stays behind the op log bridge.

- **Sheet export and import (new)** (`EX`): Reads and writes stored sheet documents.

  A Yjs port for each language reads the inputs: yjs on Node, y-rb on Ruby, pycrdt on Python. The IronCalc WASI module calculates values and writes XLSX.

  Requirements: FR-13, FR-14

**Diagram: An offline edit merges after a reconnect**

```mermaid
sequenceDiagram
  participant Ben as Ben's tab
  participant Srv as Server
  participant Ana as Ana's tab
  Ben->>Ben: Edit C3 and insert a row offline (IndexedDB)
  Ana->>Srv: Delete row 2 (doc-update)
  Srv->>Ben: Reconnect: doc-sync step 1 and 2
  Ben->>Srv: Pending updates (doc-update)
  Srv->>Ana: Relay Ben's updates
  Ana->>Ana: Merge, read with FR-4 rules, recalc
```

Elements of the diagram:

- **Offline edit** (`1`): Local updates wait.

  The connection badge shows the count of pending changes.

  Requirements: FR-6

- **Delete row 2** (`2`): A structure change.

  The row ID leaves the row list. Formulas that refer to it show #REF!.

  Requirements: FR-3

- **Sync on reconnect** (`3`): The doc-sync steps of protocol version 1.

  Ben gets the updates that he does not have.

  Requirements: FR-6

- **Pending updates** (`4`): Ben sends his updates.

  The server stores and relays them.

  Requirements: FR-6

- **Relay** (`5`): Ana gets Ben's updates.

  The same doc-update message as for a Tiptap document.

  Requirements: FR-2

- **Merge and recalc** (`6`): Both tabs converge.

  Ben's edit of C3 stays, because row 3 was not deleted. The new row goes in its place. The worker recalculates the total.

  Requirements: FR-4, NFR-1

- **Ben's tab** (`Ben`): Edits offline.

  The updates go into the IndexedDB DocStorage, so they stay after a reload.

  Requirements: FR-6

- **Server** (`Srv`): Node, Rails or Django.

  It stores and relays updates. It does not read them.

  Requirements: FR-15

- **Ana's tab** (`Ana`): Online the full time.

  Her delete goes to the server at once.

  Requirements: FR-3

## User interface and prior art

Two users edit one sheet

[Proposed]

[Embedded page: Ana's and Ben's panes of the sheet Q1 budget, with Ben offline](ui/two-panes.html)

1. The avatar stack shows each user of the sheet, with an online or offline dot.
2. The cell of another user has an outline in that user's color, so two users do not type in one cell by mistake.
3. The connection badge shows "Offline" and the count of changes that wait.
4. Ben's changes merge when he is online, and the total changes in both panes.

## Requirements

### FR-2 Live co-edit in LatticeSheet

`YjsSheetCollab` implements `SheetCollab`. A local op writes cell inputs or structure to the CRDT. A remote update becomes `WorkbookOp`s, the `Workbook` applies them, and IronCalc recalculates in the worker.

- **Given** Ana and Ben open the same sheet  
  **When** Ana types 1200 in C2  
  **Then** Ben sees 1200 in C2 and the new value of each formula that reads C2
- **Given** Ben's cell editor is open on C2  
  **When** Ana changes C2  
  **Then** Ben's editor stays open and shows that the cell changed

### FR-5 Presence on cells

The awareness of the sheet document has the cursor, the selection and the cell in edit of each user. The avatar stack and the cell outlines show them. Presence colors follow the color contract (`packages/core/src/presence-room.ts:92`).

- **Given** Ana selects C2  
  **When** Ben looks at the sheet  
  **Then** C2 has an outline in Ana's color, and Ana is in the avatar stack
- **Given** a peer sends the color "red"  
  **When** the sheet shows the peer  
  **Then** the outline is gray (`#6b7280`)

### FR-7 Per-user undo

Undo and redo in a sheet change only the edits of the local user, with the undo scope of the engine. A later edit of another user to the same cell stays.

- **Given** Ana typed 1200 in C2 and Ben then typed 900 in C3  
  **When** Ana presses Ctrl+Z  
  **Then** C2 goes back, and C3 stays 900

### NFR-3 Recalculation limit

IronCalc 0.9.1 calculates each formula on each edit (Lattice ADR 0006). The surface watches the viewport only. Remote updates in one animation frame make one recalculation.

- **Given** a sheet with 10,000 formula cells  
  **When** a remote edit arrives  
  **Then** the worker gives the changes in 300 ms or less  
  **And** the page thread stalls for less than 50 ms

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

**`handle.list(name: string): SharedList` An ordered list in a document [Changed]**

A new method of `DocHandle`, and a breaking change of the `DocEngine` interface (2.0). `SharedList` has `get`, `toArray`, `insert(index, values, origin?)`, `delete(index, count, origin?)` and `onChange`. Names that start with `dovetail:` are for Dovetail. An engine without `sheet` may throw a `CapabilityError`.

Request

```
const rows = handle.list('rows:s1')
rows.insert(2, ['r9'], origin)
```

Response

```diff
 interface EngineCapabilities {
   tiptap: boolean
   cursors: boolean
   undo: boolean
   history: boolean
   commentAnchors: boolean
+  sheet: boolean
 }
+rows.toArray() // ['r1', 'r2', 'r9', 'r3']
```

**`sheetCollab(doc: SheetDoc, options): YjsSheetCollab` A SheetCollab for LatticeSheet [Added]**

From `@dovetail-ts/sheet`. `createSheetDoc(handle)` or `openSheetDoc(handle)` gives the `SheetDoc`. The options are the `Workbook`, the user (id, name, color) and the undo origin. The result goes to `@collab` of `LatticeSheet`. `destroy()` stops the listeners.

Request

```
const doc = openSheetDoc(handle)
const collab = sheetCollab(doc, { workbook, user })
```

Response

```
collab.peers       // SheetPeer[]
await collab.apply([{ type: 'setCell', sheet: 's1', row: 'r2', col: 'c3', input: '1200' }])
```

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

## Alternatives considered

[technical]

### DEC-3 Where does the sheet code go?

The code touches the engine, Lattice and the Ember components.

| Option                                                                    | Cost                                   | Verdict                                                                                   |
| ------------------------------------------------------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------- |
| A new package `@dovetail-ts/sheet`, Lattice as peer dependencies [Chosen] | One more package and a lockfile change | A clear boundary, as `@dovetail-ts/tiptap` is for documents. [API](#data-api)             |
| In `@dovetail-ts/integrations/lattice`                                    | Low                                    | That entry is for the op log bridge and live rows; two models in one entry confuse hosts. |
| Upstream in Lattice                                                       | Work in another repo                   | Lattice must then depend on the Dovetail engine interface.                                |

**Revisit if:** Lattice wants a CRDT collab for hosts with no Dovetail.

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

- **Requirements:** FR-1 A sheet is a CRDT document on DocEngine; FR-3 Rows, columns and sheets change at the same time; FR-4 Fixed rules for states that two edits make together; FR-6 Offline edits stay after a reload; FR-8 Version history of a sheet; FR-9 Cell comments; FR-10 Activity and notifications; FR-11 XLSX export with formulas; FR-12 CSV and PDF export; FR-13 Export on the server; FR-14 XLSX import; FR-15 A Django server; FR-16 A Socket.IO transport as a fallback; FR-17 Sheets on Rails; NFR-1 Convergence; NFR-2 Edit latency; NFR-4 XLSX round trip; NFR-5 Accessibility
- **Decisions:** DEC-1 Which sync model do sheets use?; DEC-2 How do sheets ship?; DEC-4 How are cells stored in the CRDT?; DEC-5 How does a Rails or Django server read a sheet document?; DEC-6 How does the Django server carry live messages?; DEC-7 Where do conflicts resolve?
- **Items:** WI-1, WI-4, WI-5, WI-6, WI-7, WI-8, WI-9, WI-10, WI-11, WI-12, WI-13, WI-14, WI-15, FW-1, FW-2, FW-3, FW-4
- **Sections:** Problem and context; Goals and non-goals; Customers; Internal stakeholders; Users and scenarios; Current state; Security and permissions; Observability and success metrics; Future work and research; Interview record; Changelog

The full PRD: the file `index.md` of the folder of the PRD.
