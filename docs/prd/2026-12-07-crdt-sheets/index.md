# Co-edited Sheets

Product requirements

Dovetail 2.0 adds spreadsheets that many users edit at the same time, online or offline, as a CRDT document next to the Tiptap document. Users export a sheet as XLSX, CSV or PDF, and import XLSX. Export and import work in the browser and on the Node, Rails and new Django servers.

- **Status:** Draft
- **Owner:** Joe Gaudet
- **Created:** 2026-12-07
- **Updated:** 2026-12-07
- **One-pager:** None
- **Related:** None

## Summary

Today Dovetail co-edits only Tiptap documents. A sheet can be shared only through the Lattice op log bridge. That bridge needs a Node server that orders each op, loses offline edits on a reload, and has no workbook export. Dovetail 2.0 stores a sheet as a CRDT document on the `DocEngine` interface, with Yjs first. The Lattice `LatticeSheet` surface shows it through a new `SheetCollab`. The sheet gets the co-edit features of documents: presence, offline merge, per-user undo, versions, comments and activity. It adds workbook export and XLSX import in the browser and on three servers, a new Django server, and a Socket.IO transport as a fallback. The PRD has 17 functional and 5 non-functional requirements in 15 work items. The part with the most risk is convergence: rows, columns, merges and formulas that users edit offline at the same time (FR-3, FR-4, NFR-1).

## Glossary

- **Sheet document:** One CRDT document that holds a workbook: the sheets, the order of rows and columns, the cell inputs, merges, names and styles (`SheetDoc` in `@dovetail-ts/sheet`).
- **Cell input:** The text that a user types in a cell: a value or a formula in the stored ID form of Lattice. Only inputs are in the CRDT.
- **Computed value:** The result that IronCalc calculates from the inputs. Each client calculates it, and it is never stored in the CRDT.
- **Row ID and column ID:** A random ID that names a row or a column for its full life. A formula refers to IDs, so a reference stays the same after an insert.
- **Converge:** All clients that got the same updates show the same inputs, structure and computed values, in any order of delivery.
- **Op log bridge:** The bridge of Dovetail ADR 0010 that carries the server-ordered Lattice op log on a Dovetail connection. This PRD does not change it.

## Problem and context

A team that uses Dovetail for live notes also wants live tables with formulas: budgets, trackers and plans. Dovetail gives no sheet document. The only path is the Lattice op log bridge (Dovetail ADR 0010, `packages/integrations/src/lattice.ts:210`). That path has four gaps:

- It needs the Dovetail Node server: one process must order each op. A host with the `bus` option (`packages/server/src/server.ts:145`) gets two orders for one sheet.
- The client bridge does not use the write queue. Edits made offline stay only in memory and go when the page reloads.
- It does not get the document features: versions, per-user undo of the `DocEngine`, comments and activity.
- Lattice can export a grid table, but not a workbook with formulas. There is no import, and there is no export on a server.

The maintainer chose a CRDT model for sheets in the interview of 2026-12-07. Users of Rails and Django apps must get the same feature, and Django has no Dovetail server today. There is no feature one-pager.

## Goals and non-goals

### Goals

- Two or more users edit one sheet at the same time. Each change of another user shows in 250 ms at the 95th percentile on the in-page server (NFR-2).
- All clients converge after any order of edits, offline periods and reconnects: 100 runs of a fast-check test with 10 clients pass (NFR-1).
- A sheet with 10,000 formula cells recalculates a remote edit in 300 ms in the worker, with a page stall under 50 ms (NFR-3).
- A user exports a workbook as XLSX with formulas, CSV and PDF, and imports XLSX. A round trip of the fixture corpus keeps formulas, values, formats and merges (NFR-4).
- The same sheet works on the Node server, the Rails gems and a new Django server, on WebSocket, SSE, ActionCable and Socket.IO.

### Non-goals

- Pivot tables, and charts inside a sheet.
- Macros and custom JavaScript functions: IronCalc has no host function API (Lattice ADR 0006).
- The Loro and Automerge engines for sheets: 2.0 has Yjs only.
- Hosted providers (Liveblocks, Hocuspocus, PartyKit) for sheets.
- A change to the Lattice op log bridge. It stays for hosts that want a server-ordered log.

## Customers

- Ember app developers who use Dovetail: they get a sheet document and a `<Dovetail::Sheet>` component. A developer with an own engine must move to the 2.0 `DocEngine` interface.
- Rails app developers: the gems relay sheet documents as they relay other documents, and add export and import.
- Django app developers: a new `dovetail-django` package gives the full Dovetail server.
- The end users of these apps: they co-edit tables with formulas, also offline, and download them as files.

## Internal stakeholders

Joe Gaudet, the maintainer of Dovetail and of Lattice, approves this PRD and the Lattice changes that it needs. No other person reviews it.

## Users and scenarios

- Ana and Ben open the sheet "Q1 budget". Ana types a cost in C2, and Ben sees it and the new total in C4 at once, with Ana's outline on C2.
- Ben goes offline on a train, changes C3 and adds the row "Travel". Ana deletes row 2 at the same time. When Ben is online, both changes merge, and the total in both tabs is the same.
- Ana exports the workbook as XLSX for a finance team, and the file opens in Excel with its formulas.
- Error case: Ben imports an XLSX file that uses `AGGREGATE`. The import works, and the dialog tells him that 2 cells show `#NAME?`.

## [As-is] Current state

A Tiptap document lives in a `DocHandle` of a `DocEngine` (`packages/crdt/src/engine.ts:62`). A handle gives shared maps only (`packages/crdt/src/engine.ts:79`), and no ordered list. The engine reports its features in `EngineCapabilities` (`packages/crdt/src/engine.ts:15`). `createDovetail` joins an editor to a handle (`packages/tiptap/src/index.ts:135`). The handle sends `doc-sync` and `awareness` messages (`packages/protocol/src/messages.ts:126`) on a `Transport` (`packages/protocol/src/transport.ts:15`). The Node server stores the updates as bytes that it does not read (`packages/server/src/stores.ts:6`), and the Rails gem relays the same messages (`ruby/dovetail/lib/dovetail/protocol.rb:11`).

A sheet goes another way: the Lattice op log, carried in client rooms by `latticeBridge` and `latticeServerBridge` (`packages/integrations/src/lattice.ts:309`). Presence on cells comes from `cellPresence` (`packages/integrations/src/lattice.ts:131`).

**Diagram: Two paths: documents on the CRDT, sheets on the op log**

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

Elements of the diagram:

- **Tiptap editor** (`ED`): The editor of a shared document.

  The host app shows it. Its content lives in the CRDT document.

  Paths: `packages/tiptap/src/index.ts:135`

- **createDovetail** (`DV`): Joins one editor to one document handle.

  It makes the Tiptap extensions, carets, undo, versions and comments for the engine.

  Paths: `packages/tiptap/src/index.ts:135`

- **DocHandle on Yjs** (`DH`): One CRDT document.

  It gives updates, state vectors, snapshots, maps, awareness, versions and undo scopes. It has no ordered list.

  Paths: `packages/crdt/src/engine.ts:62`, `packages/crdt/src/engine.ts:79`

- **Connection** (`CN`): The client connection of Dovetail.

  It carries doc-sync, awareness and store feed messages on WebSocket, SSE or ActionCable.

  Paths: `packages/protocol/src/transport.ts:15`

- **LatticeSheet** (`LS`): The sheet surface of Lattice.

  It takes a SheetCollab in its @collab argument. Today a Lattice CollabSession fills it.

- **latticeBridge** (`LB`): Carries Lattice collab messages.

  Each client has its own room. The messages do not use the write queue, so offline edits stay only in memory.

  Paths: `packages/integrations/src/lattice.ts:210`

- **Node server or Rails gems** (`SV`): Rooms, relay, presence and the store feed.

  Both relay doc-sync and awareness without a read of the bytes. Only the Node server hosts the op log bridge.

  Paths: `packages/server/src/server.ts:145`, `ruby/dovetail/lib/dovetail/protocol.rb:11`

- **DocPersistence** (`DP`): The stored updates of each document.

  Base64 updates in order, with a size limit of 16 MiB in the memory store.

  Paths: `packages/server/src/stores.ts:6`

- **createDocServer op log** (`OL`): The server-ordered Lattice log.

  One process orders the ops of one sheet and recalculates. The server bridge keeps one instance in each process.

  Paths: `packages/integrations/src/lattice.ts:309`

## [To-be] Proposed state

A sheet becomes a document on the same path as a Tiptap document. `DocHandle` gets ordered lists, and `@dovetail-ts/sheet` defines the sheet schema on maps and lists. `YjsSheetCollab` implements the Lattice `SheetCollab`, so `LatticeSheet` needs no change. The servers relay the document as before. They read it only for export and import, with a Yjs port for each language and the IronCalc WASI module for computed values. The op log bridge stays as it is.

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

Ben's offline edit merges with Ana's delete like this:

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

The sheet surface is the Lattice `LatticeSheet`. The new `<Dovetail::Sheet>` component puts it together with the avatar stack, presence on cells, the connection badge, an export menu and an import dialog. The mock-ups use the Joinery tokens of the Dovetail demo.

Walkthrough Two users co-edit, go offline, export and import [Not made yet]

Two users edit one sheet

[Proposed]

[Embedded page: Ana's and Ben's panes of the sheet Q1 budget, with Ben offline](ui/two-panes.html)

1. The avatar stack shows each user of the sheet, with an online or offline dot.
2. The cell of another user has an outline in that user's color, so two users do not type in one cell by mistake.
3. The connection badge shows "Offline" and the count of changes that wait.
4. Ben's changes merge when he is online, and the total changes in both panes.

Export and import a sheet

[Proposed]

[Embedded page: The export menu with XLSX, CSV, PDF and server export, and the import dialog with a warning](ui/export.html)

1. XLSX exports all sheets with formulas. CSV and PDF export the sheet that is open.
2. "Export on the server" makes the file from the stored document, for a sheet that is too large for the browser.
3. The import dialog tells the user which cells use a function that the engine does not know.

### Prior art

Spreadsheet co-authoring shows each person and the cells that they work in. A web grid follows the keyboard rules of the WAI-ARIA grid pattern.

[Competitor]

### Excel co-authoring

Excel for the web and Excel for Microsoft 365, a workbook in OneDrive or SharePoint

![A sketch of a workbook with two avatars at the top and a colored outline on the cell of each person](screens/prior-coauthor.svg)

Each person sees the changes of the others in seconds, sees other selections in different colors, and sees the people in the upper right.

**Take:** a color for each person on the cell and in the avatar stack, and changes that show with no save.

**Avoid:** a lock of the file for all users when one client does not support co-authoring. Each Dovetail client merges, also when it was offline.

[Source](https://support.microsoft.com/office/7152aa8b-b791-414c-a3bb-3024e46fb104)

[UX standard]

### WAI-ARIA Authoring Practices: Grid pattern

The keyboard interaction of a data grid with editable cells

![A sketch of a grid with one focused cell and the keys for move, edit and stop edit](screens/prior-grid-keys.svg)

Arrow keys move one cell and stop at the edge. Enter or F2 starts an edit, and Escape stops it.

**Take:** these keys stay the same when a remote change arrives, and a remote change never moves the focus.

**Avoid:** a remote change that closes the cell editor of the local user. The surface calls `remoteChange()` on the open editor instead.

[Source](https://www.w3.org/WAI/ARIA/apg/patterns/grid/)

## Requirements

A functional requirement is `FR-n`. A non-functional requirement is `NFR-n`. Each has Given/When/Then acceptance criteria, which become the first tests.

### FR-1 A sheet is a CRDT document on DocEngine

`DocHandle` gets `list(name)`, a `SharedList` of JSON values with insert, delete and a change listener, and `EngineCapabilities` gets `sheet`. `createSheetDoc(handle)` makes the sheet schema; `openSheetDoc(handle)` reads it. An engine with `sheet: false` gives a `CapabilityError`.

- **Given** a Yjs handle  
  **When** the host calls `createSheetDoc(handle)`  
  **Then** the document has one sheet "Sheet1" with 100 rows and 26 columns  
  **And** a second client that syncs the document reads the same sheet
- **Given** a Loro handle  
  **When** the host calls `createSheetDoc(handle)`  
  **Then** it throws a `CapabilityError` for `sheet`

### FR-2 Live co-edit in LatticeSheet

`YjsSheetCollab` implements `SheetCollab`. A local op writes cell inputs or structure to the CRDT. A remote update becomes `WorkbookOp`s, the `Workbook` applies them, and IronCalc recalculates in the worker.

- **Given** Ana and Ben open the same sheet  
  **When** Ana types 1200 in C2  
  **Then** Ben sees 1200 in C2 and the new value of each formula that reads C2
- **Given** Ben's cell editor is open on C2  
  **When** Ana changes C2  
  **Then** Ben's editor stays open and shows that the cell changed

### FR-3 Rows, columns and sheets change at the same time

Rows and columns are lists of IDs. Insert, delete and move of rows, columns and sheets converge. A formula that refers to a deleted row, column or sheet shows `#REF!`. A range end on a deleted row moves inward, as Lattice `shrinkDeleted` does.

- **Given** Ana and Ben are offline  
  **When** Ana deletes row 2 and Ben inserts a row before row 3  
  **And** both go online  
  **Then** both tabs show the same rows in the same order
- **Given** C4 is `=SUM(C2:C3)`  
  **When** a user deletes row 3  
  **Then** C4 shows `=SUM(C2:C2)` in A1 text, and its value in each tab is the same

### FR-4 Fixed rules for states that two edits make together

Two edits can each be valid and make an invalid state together. `SheetDoc` resolves each case when it reads, with a rule that gives the same result on each client. Two writes to one cell keep the write that Yjs orders last. Of two overlapping merges, the merge with the lower ID shows, and the other stays hidden. A formula cycle shows the error of IronCalc.

- **Given** Ana merges A1:B2 and Ben merges B2:C3 offline  
  **When** both go online  
  **Then** both tabs show the same one merge  
  **And** the other merge stays in the document, so an undo of the first merge shows it
- **Given** Ana sets A1 to `=B1` and Ben sets B1 to `=A1` offline  
  **When** both go online  
  **Then** both tabs show the same cycle error in A1 and B1

### FR-5 Presence on cells

The awareness of the sheet document has the cursor, the selection and the cell in edit of each user. The avatar stack and the cell outlines show them. Presence colors follow the color contract (`packages/core/src/presence-room.ts:92`).

- **Given** Ana selects C2  
  **When** Ben looks at the sheet  
  **Then** C2 has an outline in Ana's color, and Ana is in the avatar stack
- **Given** a peer sends the color "red"  
  **When** the sheet shows the peer  
  **Then** the outline is gray (`#6b7280`)

### FR-6 Offline edits stay after a reload

The updates of a sheet document go into the IndexedDB `DocStorage`, as the updates of a Tiptap document do, and merge when the client is online.

- **Given** Ben is offline and changes C3  
  **When** he reloads the page and then goes online  
  **Then** the server and Ana get his change
- **Given** Ben is offline with 2 changes  
  **When** he looks at the connection badge  
  **Then** it shows "Offline" and 2 changes that wait

### FR-7 Per-user undo

Undo and redo in a sheet change only the edits of the local user, with the undo scope of the engine. A later edit of another user to the same cell stays.

- **Given** Ana typed 1200 in C2 and Ben then typed 900 in C3  
  **When** Ana presses Ctrl+Z  
  **Then** C2 goes back, and C3 stays 900

### FR-8 Version history of a sheet

A user makes a named version, opens a version as a preview, and restores it. `DocVersions` keeps the content roots of the sheet schema. A restore keeps the comment threads.

- **Given** a version "Before review" exists  
  **When** Ana restores it  
  **Then** each tab shows the cells of that version  
  **And** the comment threads stay

### FR-9 Cell comments

A comment thread is anchored on a sheet ID, a row ID and a column ID in `dovetail:threads`. A thread moves with its row when rows move, and shows as detached when its row is deleted.

- **Given** a thread on C3  
  **When** a user inserts a row above row 3  
  **Then** the thread is on C4
- **Given** a thread on row 3  
  **When** a user deletes row 3  
  **Then** the thread shows as detached, and its comments stay

### FR-10 Activity and notifications

Edits and comments of a sheet send activity events, grouped by actor and verb. A comment that names a user sends a notification to that user's room.

- **Given** Ana edits 12 cells in one minute  
  **When** Ben opens the activity feed of the sheet  
  **Then** it shows one item "Ana edited 12 cells"

### FR-11 XLSX export with formulas

`exportSheet(doc, { format: 'xlsx' })` writes all sheets, with formulas in A1 text and computed values. It keeps the Lattice number formats, merges, frozen panes, column widths and notes. It loads `@ironcalc/wasm-xlsx` only on export.

- **Given** a workbook with 2 sheets and a cross-sheet formula  
  **When** Ana exports XLSX  
  **Then** the file has 2 sheets, and the formula reads `=Notes!B2*2`

### FR-12 CSV and PDF export

CSV writes the computed values of the open sheet, with formula text escaped by default. PDF writes the used range of the open sheet with `toPdf`.

- **Given** a cell has the text `=cmd|' /C calc'!A0`  
  **When** Ana exports CSV  
  **Then** the cell starts with `'` in the file
- **Given** a sheet with 120 rows  
  **When** Ana exports PDF  
  **Then** the header row repeats on each page

### FR-13 Export on the server

The Node server, the Rails gems and the Django server each give `GET /dovetail/sheets/{room}/{doc}/export`. It loads the stored updates, reads the inputs with the Yjs port of the language, calculates with the IronCalc WASI module, and sends the file. The same fixture gives the same bytes of values on the three servers.

- **Given** a user who can join the room  
  **When** the user calls the export with `format=xlsx`  
  **Then** the response is the XLSX file, with the values that a browser export gives
- **Given** a user who cannot join the room  
  **When** the user calls the export  
  **Then** the response is 403

### FR-14 XLSX import

`importXlsx(bytes, …)` in the browser and `POST /dovetail/sheets/{room}/import` on each server make a new sheet document from an XLSX file. They give the cells that show `#NAME?`.

- **Given** an XLSX file with 3 sheets and 2 cells that use `AGGREGATE`  
  **When** Ben imports it  
  **Then** a new sheet document has 3 sheets  
  **And** the result names the 2 cells
- **Given** a file that is not XLSX, or over the size limit  
  **When** Ben imports it  
  **Then** the import stops with a clear error, and no document is made

### FR-15 A Django server

The new `dovetail-django` package is the full Dovetail server. It has the protocol parse, rooms, the doc relay, awareness, the store feed and notifications. It also has the `authorize` hook, Postgres stores and the bus. It passes the conformance suite, as the Node server and the Rails gems do.

- **Given** a Django app with `dovetail-django`  
  **When** the conformance suite runs against it  
  **Then** each case passes
- **Given** two Django processes on one Postgres bus  
  **When** Ana is on one process and Ben on the other  
  **Then** each change of Ana reaches Ben

### FR-16 A Socket.IO transport as a fallback

`@dovetail-ts/transport-socketio` carries the same protocol on Socket.IO. The Node server and the Django server accept it. A client can try WebSocket, then SSE, then Socket.IO.

- **Given** a network that stops WebSocket and SSE  
  **When** the client starts with the fallback order  
  **Then** it connects on Socket.IO and co-edits the sheet
- **Given** the conformance suite on the Socket.IO transport  
  **When** it runs against Node and Django  
  **Then** each case passes

### FR-17 Sheets on Rails

The Rails gems relay sheet documents with no change, and add the export and import endpoints with `y-rb` and the `wasmtime` gem.

- **Given** a Rails app with `dovetail-rails`  
  **When** two users edit one sheet over ActionCable  
  **Then** both see each change, and the server export gives the same values as a browser export

### NFR-1 Convergence

A fast-check test runs 10 clients with random cell writes, formulas, row and column inserts, deletes and moves, merges, offline periods, reordered delivery and reconnects.

- **Given** 100 runs of the test  
  **When** all updates arrive  
  **Then** all clients hold the same inputs, structure and computed values  
  **And** a new engine loaded from the final document gives the same values

### NFR-2 Edit latency

The time from a local cell edit to the paint of the new value in another tab. The benchmark uses `inPageServer()` and a sheet of 1,000 cells and 100 formulas.

- **Given** 200 edits in the benchmark  
  **When** the benchmark measures each edit  
  **Then** the 95th percentile is 250 ms or less

### NFR-3 Recalculation limit

IronCalc 0.9.1 calculates each formula on each edit (Lattice ADR 0006). The surface watches the viewport only. Remote updates in one animation frame make one recalculation.

- **Given** a sheet with 10,000 formula cells  
  **When** a remote edit arrives  
  **Then** the worker gives the changes in 300 ms or less  
  **And** the page thread stalls for less than 50 ms

### NFR-4 XLSX round trip

A fixture corpus of XLSX files goes through import, then export.

- **Given** each file of the corpus  
  **When** it is imported and exported  
  **Then** the formulas, values, number formats and merges are the same as in the source file

### NFR-5 Accessibility

The sheet keeps the keys of the WAI-ARIA grid pattern. A remote change does not move the focus, and an axe audit of each story passes.

- **Given** the focus is on B2  
  **When** a remote update changes 50 cells  
  **Then** the focus stays on B2  
  **And** the axe audit has no violation

## Data model and API changes

### Data model

A sheet document holds the workbook as shared maps and lists inside one CRDT document; the server tables do not change.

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

No migration and no backfill: a sheet is a new document, and Tiptap documents do not change. The server tables of Node and Rails do not change. Django gets two tables in its own package: `dovetail_doc_update` and `dovetail_notification`. The size limit of a document stays 16 MiB of base64 in the memory store. A host can export a sheet as a file, and the case package of a host does not see sheet documents.

### API

The API gets the sheet functions of the client, the export and import endpoints of each server, and the Socket.IO transport.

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

**`exportSheet(doc, { format, sheet?, ironcalc? }): Promise<Blob>` Export and import in the browser [Added]**

`format` is `xlsx`, `csv` or `pdf`. `csv` and `pdf` take the open `sheet`. `xlsx` takes the loaded `@ironcalc/wasm-xlsx` module. `importXlsx(bytes, { handle, ironcalc })` fills an empty handle and gives the cells that show `#NAME?`. Both run in a worker.

Request

```
const file = await exportSheet(doc, { format: 'xlsx', ironcalc })
const result = await importXlsx(bytes, { handle, ironcalc })
```

Response

```
file.type   // 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
result      // { sheets: 3, cells: 1840, unknownFunctions: ['Costs!D4', 'Costs!D9'] }
```

**GET `/dovetail/sheets/{room}/{doc}/export` Export a stored sheet on the server [Added]**

On the Node server, the Rails gems and the Django server. The `authorize` hook must allow `join` for the room, else 403. 404 when the document does not exist, 422 when its kind is not `sheet`. `format` is `xlsx`, `csv` or `pdf`; `sheet` is needed for `csv` and `pdf`. The response streams the file. A GET changes nothing, so a retry is safe.

Request

```
GET /dovetail/sheets/team-7/q1-budget/export?format=xlsx
Authorization: Bearer <token>
```

Response

```
200 OK
Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet
Content-Disposition: attachment; filename="q1-budget.xlsx"
```

**POST `/dovetail/sheets/{room}/import` Make a sheet from an XLSX file on the server [Added]**

The `authorize` hook must allow `write` for the room, else 403. The body is the file, at most 20 MB (a host can change the limit). 413 over the limit, 422 when the file is not XLSX. The `Idempotency-Key` header makes a retry give the same document.

Request

```
POST /dovetail/sheets/team-7/import?doc=vendor-costs
Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet
Idempotency-Key: 6f1c…
```

Response

```
201 Created
{ "doc": "vendor-costs", "sheets": 3, "cells": 1840,
  "unknownFunctions": ["Costs!D4", "Costs!D9"] }
```

**`socketIoTransport(url, options): Transport` The Socket.IO transport [Added]**

From `@dovetail-ts/transport-socketio`. It implements `Transport` and calls `parseMessage` on each message. `fallbackTransport([ws, sse, socketIo])` tries each transport in order and keeps the first that opens. The token comes from `getToken()`, as for the other transports.

Request

```
const transport = fallbackTransport([
  wsTransport(wsUrl), sseTransport(sseUrl), socketIoTransport(ioUrl),
])
```

Response

```
transport.kind // 'socket.io' when the first two did not open
```

The server classes behind the endpoints: a reader of stored documents for each language, the IronCalc WASI runtime, and the new Django server.

**Diagram: Backend classes**

_Current:_

```mermaid
classDiagram
  class NodeServer {
    +handleWrite(write)
    +publish(room, doc)
    +authorize(user, room, action)
  }
  class DocPersistence {
    <<interface>>
    +append(room, doc, update)
    +load(room, doc) string[]
  }
  class RailsServer {
    +receive(message)
  }
  NodeServer --> DocPersistence
  RailsServer --> DocPersistence
```

_Proposed:_

```mermaid
classDiagram
  class NodeServer {
    +handleWrite(write)
    +publish(room, doc)
    +authorize(user, room, action)
    +sheetRoutes() Router
    +socketIo(io)
  }
  class DocPersistence {
    <<interface>>
    +append(room, doc, update)
    +load(room, doc) string[]
  }
  class RailsServer {
    +receive(message)
    +sheet_routes()
  }
  class DjangoServer {
    +consumer() AsyncWebsocketConsumer
    +sse_view(request)
    +socketio_app() ASGIApp
    +urls() list
  }
  class SheetReader {
    +load(updates) SheetInputs
    +write(inputs) updates
  }
  class SheetExporter {
    +export(inputs, format, sheet) bytes
    +import(bytes) SheetInputs
  }
  class IronCalcWasi {
    +evaluate(inputs) values
    +to_xlsx(inputs, values) bytes
    +from_xlsx(bytes) inputs
  }
  NodeServer --> DocPersistence
  RailsServer --> DocPersistence
  DjangoServer --> DocPersistence
  NodeServer --> SheetExporter
  RailsServer --> SheetExporter
  DjangoServer --> SheetExporter
  SheetExporter --> SheetReader
  SheetExporter --> IronCalcWasi
```

Elements of the diagram:

- **Node server** (`NodeServer`): Gets sheet routes and Socket.IO.

  sheetRoutes() adds the export and import endpoints. socketIo(io) attaches the protocol to a socket.io server.

  Why: Export and import need the stored document, and the Node server owns it. Socket.IO is the fallback of FR-16.

  Requirements: FR-13, FR-14, FR-16

  Paths: `packages/server/src/server.ts:145`

- **DocPersistence**: No change.

  The exporter loads updates through it on each server.

  Paths: `packages/server/src/stores.ts:6`

- **Rails server** (`RailsServer`): Gets sheet routes.

  sheet_routes mounts the export and import endpoints in the engine. The relay does not change.

  Why: FR-17 gives Rails the same export and import as Node.

  Requirements: FR-17

  Paths: `ruby/dovetail/lib/dovetail/protocol.rb:11`

- **Django server (new)** (`DjangoServer`): The dovetail-django package.

  A Channels consumer for WebSocket, an ASGI view for SSE, a python-socketio ASGI app, and the URL routes. It runs the same protocol checks and conformance cases as Node.

  Why: Django apps have no Dovetail server today (FR-15).

  Requirements: FR-15, FR-16

- **SheetReader (new)** (`SheetReader`): Reads and writes the sheet schema.

  yjs on Node, y-rb on Ruby, pycrdt on Python. A shared fixture of updates proves that the three give the same inputs.

  Why: The server never reads document bytes today, and export must read the inputs.

  Requirements: FR-13, FR-14

- **SheetExporter (new)** (`SheetExporter`): Export and import on a server.

  It calls the reader and IronCalc, and writes XLSX, CSV with escaped formula text, or PDF.

  Why: One class for each language keeps the three endpoints the same.

  Requirements: FR-12, FR-13, FR-14

- **IronCalcWasi (new)** (`IronCalcWasi`): The IronCalc module for wasm32-wasip1.

  Node uses node:wasi, Ruby the wasmtime gem, Python wasmtime. The module has no file system and no network (Lattice ADR 0007).

  Why: Export needs computed values, and the three hosts must give the same values.

  Requirements: FR-11, FR-13

### Frontend

The frontend gets the sheet document, its collab for `LatticeSheet`, and the `<Dovetail::Sheet>` component with its export menu and import dialog.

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

## Security and permissions

- Access uses the host `authorize` hook (`packages/server/src/server.ts:104`). Join of the room gives read and export. Write gives edit and import.
- Each XLSX file is untrusted input. In the browser it is parsed by IronCalc in a worker. On a server it is parsed by the WASI module, which has no file system and no network. The import limit is 20 MB and 200,000 cells.
- CSV export escapes text that starts with `=`, `+`, `-`, `@`, a tab or a CR, so a formula does not run when a user opens the file.
- Presence names, comment authors and colors are client data (ADR 0025). Only `user.id` comes from the server.
- The Socket.IO endpoints take the token of `getToken()` and refuse an origin that the host does not allow.
- No new data goes to another party. Cell contents can be personal data of the host's users; the host owns them, as it owns document contents today.

## Observability and success metrics

- CI: the convergence test (NFR-1), the latency and recalculation benchmarks (NFR-2, NFR-3) and the round trip corpus (NFR-4) run in `pnpm gate`. A benchmark over its limit fails the gate.
- CI: the conformance suite runs on 3 servers (Node, Rails, Django) and on each of their transports, Socket.IO included.
- Servers log each export and import with the room, the document, the format, `size_bytes` and `processing_time`, but never cell contents.
- The inspector panel shows the sheet document: its size, the pending updates and the peers.
- Adoption: npm downloads of `@dovetail-ts/sheet` and PyPI downloads of `dovetail-django`, 90 days after 2.0.

## Rollout and migration

Sheets ship in Dovetail 2.0, a major release, because the `DocEngine` interface gets `list` and `sheet`. The protocol stays version 1. The order: the packages go to npm with the `next` tag as `2.0.0-beta.n`, the gems and `dovetail-django` as pre-releases. The guide gets a migration page for engine authors. After the gate and the demo pass on all servers, `2.0.0` goes to `latest`.

No data migration: sheets are new documents. To go back, a host stays on 1.x; a 1.x client cannot open a sheet document, and its Tiptap documents still work with 2.0 servers.

## Work items

Proposed issues for the tracker. One item or more covers each requirement. The chart below comes from the cards. Click an item for its scope.

**Diagram: Work item dependencies · 15 items · 92 pts · bar length is points**

```mermaid
---
config:
  gantt:
    barHeight: 22
    barGap: 6
    fontSize: 13
    sectionFontSize: 13
    leftPadding: 110
    rightPadding: 40
    topPadding: 36
    useWidth: 1100
---
gantt
  dateFormat YYYY-MM-DD
  axisFormat %d
  todayMarker off
  section Client
  WI-1 :wi1, 2026-01-05, 5d
  WI-2 :wi2, after wi1, 8d
  WI-3 :wi3, after wi2, 8d
  WI-4 :wi4, after wi3, 5d
  WI-5 :wi5, after wi3, 3d
  WI-6 :wi6, after wi3, 5d
  WI-7 :wi7, after wi6, 3d
  WI-8 :wi8, after wi2, 8d
  WI-9 :wi9, after wi8, 5d
  section Server
  WI-10 :wi10, after wi8 wi9, 5d
  WI-14 :wi14, after wi12, 8d
  section Rails
  WI-11 :wi11, after wi10, 8d
  section Django
  WI-12 :wi12, 2026-01-05, 13d
  WI-13 :wi13, after wi12 wi10, 5d
  section Docs
  WI-15 :wi15, after wi4 wi5 wi7 wi11 wi13 wi14, 3d
```

### WI-1 DocEngine 2.0: SharedList and the sheet capability

`list(name)` on `DocHandle`, `sheet` in `EngineCapabilities`, the Yjs implementation, and `sheet: false` for Loro and Automerge. Unit tests for insert, delete, origins and undo of lists.

- **Covers:** [`FR-1`](#FR-1)
- **Depends on:** None
- **Estimate:** 5 pts
- **Team:** Client
- **Issue:** No issue yet

### WI-2 The sheet schema and SheetDoc, with the convergence test

The new package `@dovetail-ts/sheet`, the schema of the data model and the FR-4 rules. A written schema in `docs/sheet-schema.md`, and the fast-check test with 10 clients and 100 runs.

- **Covers:** [`FR-1`](#FR-1) [`FR-3`](#FR-3) [`FR-4`](#FR-4) [`NFR-1`](#NFR-1)
- **Depends on:** [`WI-1`](#WI-1)
- **Estimate:** 8 pts
- **Team:** Client
- **Issue:** No issue yet

### WI-3 YjsSheetCollab for LatticeSheet

`apply`, `onRemote`, `undo`, `redo` and presence on the awareness, with batched remote changes. The 10,000-formula benchmark passes.

- **Covers:** [`FR-2`](#FR-2) [`FR-5`](#FR-5) [`FR-7`](#FR-7) [`NFR-3`](#NFR-3)
- **Depends on:** [`WI-2`](#WI-2)
- **Estimate:** 8 pts
- **Team:** Client
- **Issue:** No issue yet

### WI-4 The Dovetail::Sheet component, harness and stories

The component, `SheetHarness` in `@dovetail-ts/test-support`, and Jig stories: two panes, offline, merge, large sheet. The latency benchmark and the axe audits pass.

- **Covers:** [`FR-2`](#FR-2) [`FR-5`](#FR-5) [`NFR-2`](#NFR-2) [`NFR-5`](#NFR-5)
- **Depends on:** [`WI-3`](#WI-3)
- **Estimate:** 5 pts
- **Team:** Client
- **Issue:** No issue yet

### WI-5 Offline sheets in IndexedDB

Sheet updates in the IndexedDB `DocStorage`, the count of pending changes on the badge, and a reload test with `NetworkSwitch` and `FakeClock`.

- **Covers:** [`FR-6`](#FR-6)
- **Depends on:** [`WI-3`](#WI-3)
- **Estimate:** 3 pts
- **Team:** Client
- **Issue:** No issue yet

### WI-6 Versions and cell comments for sheets

Versions of the sheet roots, and threads anchored on IDs that move with rows and show as detached after a delete.

- **Covers:** [`FR-8`](#FR-8) [`FR-9`](#FR-9)
- **Depends on:** [`WI-3`](#WI-3)
- **Estimate:** 5 pts
- **Team:** Client
- **Issue:** No issue yet

### WI-7 Activity events and notifications for sheets

Grouped edit events in the activity feed, and a notification for a user that a comment names.

- **Covers:** [`FR-10`](#FR-10)
- **Depends on:** [`WI-6`](#WI-6)
- **Estimate:** 3 pts
- **Team:** Client
- **Issue:** No issue yet

### WI-8 Workbook export in the browser and the export menu

`exportSheet` for XLSX, CSV and PDF, the workbook writer upstream in `@ember-lattice/export`, and the menu of `<Dovetail::Sheet>`.

- **Covers:** [`FR-11`](#FR-11) [`FR-12`](#FR-12) [`NFR-4`](#NFR-4)
- **Depends on:** [`WI-2`](#WI-2)
- **Estimate:** 8 pts
- **Team:** Client
- **Issue:** No issue yet

### WI-9 XLSX import in the browser and the import dialog

`importXlsx`, the size and cell limits, the list of unknown functions, and the round trip corpus.

- **Covers:** [`FR-14`](#FR-14) [`NFR-4`](#NFR-4)
- **Depends on:** [`WI-8`](#WI-8)
- **Estimate:** 5 pts
- **Team:** Client
- **Issue:** No issue yet

### WI-10 Export and import endpoints on the Node server

`sheetRoutes()` with the Node `SheetReader` and `IronCalcWasi`, and permission tests for join and write.

- **Covers:** [`FR-13`](#FR-13) [`FR-14`](#FR-14)
- **Depends on:** [`WI-8`](#WI-8) [`WI-9`](#WI-9)
- **Estimate:** 5 pts
- **Team:** Server
- **Issue:** No issue yet

### WI-11 Sheets on Rails: export and import with y-rb and wasmtime

The Ruby reader and exporter, the routes, and the shared fixture that proves the same values as Node.

- **Covers:** [`FR-13`](#FR-13) [`FR-14`](#FR-14) [`FR-17`](#FR-17)
- **Depends on:** [`WI-10`](#WI-10)
- **Estimate:** 8 pts
- **Team:** Rails
- **Issue:** No issue yet

### WI-12 dovetail-django: the full Dovetail server

The protocol parse, rooms, the doc relay, awareness, the store feed, notifications, the `authorize` hook, Postgres stores and the bus, over Channels and SSE. The conformance suite passes.

- **Covers:** [`FR-15`](#FR-15)
- **Depends on:** None
- **Estimate:** 13 pts
- **Team:** Django
- **Issue:** No issue yet

### WI-13 Sheets on Django: export and import with pycrdt and wasmtime

The Python reader and exporter, the URL routes, and the shared fixture.

- **Covers:** [`FR-13`](#FR-13) [`FR-14`](#FR-14)
- **Depends on:** [`WI-12`](#WI-12) [`WI-10`](#WI-10)
- **Estimate:** 5 pts
- **Team:** Django
- **Issue:** No issue yet

### WI-14 The Socket.IO transport on Node and Django

`@dovetail-ts/transport-socketio`, `fallbackTransport`, the Node and Django adapters, and the conformance suite over Socket.IO.

- **Covers:** [`FR-16`](#FR-16)
- **Depends on:** [`WI-12`](#WI-12)
- **Estimate:** 8 pts
- **Team:** Server
- **Issue:** No issue yet

### WI-15 Guide, demo, migration page and the 2.0 release

A guide page for sheets, a sheet pane in the live demo, the migration page for engine authors, and the beta, then the 2.0.0 release.

- **Covers:** [`FR-2`](#FR-2)
- **Depends on:** [`WI-4`](#WI-4) [`WI-5`](#WI-5) [`WI-7`](#WI-7) [`WI-11`](#WI-11) [`WI-13`](#WI-13) [`WI-14`](#WI-14)
- **Estimate:** 3 pts
- **Team:** Docs
- **Issue:** No issue yet

## Future work and research

Two spikes decide details before their work items start, and two stretch goals wait for a later release.

### FW-1 How often can remote updates recalculate?

Measure the 10,000-formula sheet with remote edits at 1, 10 and 50 edits a second, and batches of one frame, 100 ms and 250 ms.

**Decides:** the batch interval of `YjsSheetCollab`, before WI-3. Joe Gaudet decides.

- **Kind:** Spike
- **Time box:** 3d
- **Covers:** [`NFR-3`](#NFR-3)
- **After:** None

### FW-2 Can Rails accept Socket.IO?

Look for a maintained Socket.IO server for Ruby or Rack, and test one against the conformance suite.

**Decides:** if Rails gets Socket.IO in 2.0, or only WebSocket and ActionCable. Joe Gaudet decides.

- **Kind:** Spike
- **Time box:** 2d
- **Covers:** [`FR-16`](#FR-16)
- **After:** None

### FW-3 Sheets on Loro

A Loro `SharedList` on `LoroMovableList`, so Loro reports `sheet: true`.

- **Kind:** Stretch goal
- **Covers:** None
- **After:** None

### FW-4 Sheets on hosted Yjs providers

Liveblocks and Hocuspocus relay Yjs documents, so a sheet can sync there. Export and import need a server of the host.

- **Kind:** Stretch goal
- **Covers:** None
- **After:** None

## Alternatives considered

Two product decisions (the sync model and the release) and five technical decisions had more than one good answer.

### Product decisions

[product]

### DEC-1 Which sync model do sheets use?

ADR 0010 chose the server-ordered Lattice op log, because a sheet needs one recalculation. A CRDT gives offline merge and the document features, but each client must recalculate and conflicts resolve without a server.

| Option                                                                             | Cost                                                         | Verdict                                                                                                                                                |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A CRDT sheet on `DocEngine`, Yjs first [Chosen]                                    | A new schema, the FR-4 rules and a Yjs reader on each server | Offline merge, the bus works, Rails and Django relay with no change, and versions, undo and comments come from the engine. [Proposed state](#proposed) |
| Do nothing: sheets only on the op log bridge                                       | No work                                                      | No offline edits after a reload, Node only, no export of a workbook.                                                                                   |
| The op log on Dovetail, with a Postgres store and one owner process for each sheet | Medium: storage, owner lock, offline queue                   | Needs the Dovetail server for each sheet and drops offline edits on a conflict.                                                                        |

**Revisit if:** FW-1 shows that clients cannot recalculate remote updates in the NFR-3 limit, or NFR-1 finds a case with no rule that converges.

[product]

### DEC-2 How do sheets ship?

The `DocEngine` interface changes, so a third-party engine breaks.

| Option                                 | Cost                              | Verdict                                                                                                       |
| -------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Dovetail 2.0, a major release [Chosen] | A migration page and a beta       | Semver tells engine authors about the change. [Rollout](#rollout)                                             |
| Do nothing: no sheets in Dovetail      | Users keep the op log bridge      | The problem stays.                                                                                            |
| 1.2 minor, marked preview              | An optional method on `DocHandle` | An optional method hides the capability in types, and the change still breaks engines that check all members. |

**Revisit if:** no change to `DocEngine` is necessary after WI-1.

### Technical decisions

[technical]

### DEC-3 Where does the sheet code go?

The code touches the engine, Lattice and the Ember components.

| Option                                                                    | Cost                                   | Verdict                                                                                   |
| ------------------------------------------------------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------- |
| A new package `@dovetail-ts/sheet`, Lattice as peer dependencies [Chosen] | One more package and a lockfile change | A clear boundary, as `@dovetail-ts/tiptap` is for documents. [API](#data-api)             |
| In `@dovetail-ts/integrations/lattice`                                    | Low                                    | That entry is for the op log bridge and live rows; two models in one entry confuse hosts. |
| Upstream in Lattice                                                       | Work in another repo                   | Lattice must then depend on the Dovetail engine interface.                                |

**Revisit if:** Lattice wants a CRDT collab for hosts with no Dovetail.

[technical]

### DEC-4 How are cells stored in the CRDT?

The layout sets the merge rules and the size of an update.

| Option                                                                        | Cost                                  | Verdict                                                                                                                 |
| ----------------------------------------------------------------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| One map for each sheet, one key for each cell (row ID and column ID) [Chosen] | A key of about 20 bytes for each cell | Writes to two cells both stay, the last write to one cell wins, and empty cells cost nothing. [Data model](#data-model) |
| One map for each row                                                          | Many shared types                     | A row delete is simple, but a column change writes each row map.                                                        |
| Cells in the row lists, by position                                           | Low size                              | A position changes on each insert, so concurrent edits go to the wrong cell.                                            |

**Revisit if:** a sheet of 100,000 cells is over the 16 MiB document limit.

[technical]

### DEC-5 How does a Rails or Django server read a sheet document?

Export and import must read Yjs updates outside JavaScript.

| Option                                                                           | Cost                                   | Verdict                                                                                 |
| -------------------------------------------------------------------------------- | -------------------------------------- | --------------------------------------------------------------------------------------- |
| A Yjs port for each language: yjs, y-rb, pycrdt (all on Yrs except yjs) [Chosen] | Three readers and a shared fixture     | No second process, and the servers stay self-contained. [Backend classes](#fig-backend) |
| A Node service that Rails and Django call                                        | One reader, one more service to deploy | Each Rails or Django host must then run Node.                                           |

**Revisit if:** y-rb or pycrdt gives a different result than yjs on the shared fixture.

[technical]

### DEC-6 How does the Django server carry live messages?

Django has no built-in socket server.

| Option                                                                     | Cost                       | Verdict                                                                                               |
| -------------------------------------------------------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------- |
| Channels WebSocket, an ASGI SSE view, and Socket.IO as a fallback [Chosen] | Three entry points to test | The same transports as Node, and a path through networks that stop WebSocket and SSE. [FR-16](#FR-16) |
| SSE only, with plain ASGI views                                            | Low                        | No WebSocket, and no fallback.                                                                        |

**Revisit if:** the Socket.IO conformance cost is high and no user needs the fallback.

[technical]

### DEC-7 Where do conflicts resolve?

A CRDT accepts each edit, also edits that are invalid together.

| Option                                            | Cost                      | Verdict                                                                                        |
| ------------------------------------------------- | ------------------------- | ---------------------------------------------------------------------------------------------- |
| On read, with a fixed rule for each case [Chosen] | The rules and their tests | Works offline and on each server, and keeps the data, so undo can bring it back. [FR-4](#FR-4) |
| A server that refuses invalid updates             | A Yjs reader in the relay | Offline clients would lose edits, and a relay must then read each update.                      |

**Revisit if:** users find a resolved state that is not clear to them.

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

## Interview record

Each question of the interview with its answer and its source. A fact from the code or a document, a question that the author did not ask, and an assumption are rows too.

| Question                                                                 | Answer                                                                                                                                                       | Source                                           |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------ |
| There is no approved one-pager for this feature. What do you want to do? | Continue with none.                                                                                                                                          | User                                             |
| Which sync model do Dovetail sheets use?                                 | A CRDT on `DocEngine`: rows and columns as ID lists, cells in a map.                                                                                         | User                                             |
| Which of these are in scope for the first release?                       | XLSX import, server-side export, Rails, Yjs only, and Django.                                                                                                | User                                             |
| Which export formats must ship in the first release?                     | XLSX with formulas, CSV for each sheet, PDF of a sheet.                                                                                                      | User                                             |
| What should the first release have for Django?                           | The full Dovetail server.                                                                                                                                    | User                                             |
| Which targets prove that co-edited sheets work?                          | The convergence test, edit latency, the recalculation limit and the XLSX round trip.                                                                         | User                                             |
| Where does the sheet code go in Dovetail?                                | A new `@dovetail-ts/sheet`.                                                                                                                                  | User                                             |
| How do sheets ship?                                                      | 2.0, a major release.                                                                                                                                        | User                                             |
| Which co-edit features must sheets have in 2.0?                          | Per-user undo, version history, cell comments, activity and notifications.                                                                                   | User                                             |
| What do readers expect that sheets 2.0 does not do?                      | Pivot tables and charts, macros and custom functions, Loro and Automerge, hosted providers.                                                                  | User                                             |
| How does the PRD show the screens?                                       | Mock-ups.                                                                                                                                                    | User                                             |
| How does the Django server carry live messages?                          | "All with socket.io fallback", and "We should support socket io": read as Channels WebSocket, ASGI SSE and a Socket.IO fallback, with Socket.IO on Node too. | User                                             |
| Is this a change to a thing that exists, or a new thing?                 | Standard: Dovetail exists, and sheets are added to it.                                                                                                       | Code: `packages/crdt/src/engine.ts`              |
| Who owns the PRD and approves it?                                        | Joe Gaudet, the maintainer and the author of each commit.                                                                                                    | Code: git log of `joegaudet/dovetail`            |
| Which customers is this for?                                             | Ember, Rails and Django app developers, and their end users. The config has no `prd.audiences`.                                                              | Assumption: the users of the Dovetail packages   |
| Who in the company must review this?                                     | None other than the maintainer.                                                                                                                              | Assumption: a project with one maintainer        |
| Which compliance rule applies?                                           | None: the config has no `prd.regimes`, and the host owns the cell contents.                                                                                  | Assumption: no `prd.regimes` key means no regime |
| Which teams do the work, and what is the unit of the estimates?          | Areas as teams (Client, Server, Rails, Django, Docs), in points.                                                                                             | Assumption: the repo has one person              |
| Which product or UX standard is the best example?                        | Excel co-authoring and the WAI-ARIA grid pattern.                                                                                                            | Assumption: prior art found by web search        |
| Is there a walkthrough of the flow?                                      | Not yet: empty until Shipped.                                                                                                                                | Assumption: nothing is built                     |
| Which name, accent colour and logo do the pages get?                     | Dovetail, `#155e75`, `docs/site/logo.svg`.                                                                                                                   | Code: `.skillsaw/config.json`                    |
| Which design system do the mock-ups use?                                 | The Joinery tokens and the zinc theme of the demo, in the demo two-pane layout.                                                                              | Code: `test-app/app/app.ts`                      |
| Does a decision need an ADR?                                             | Yes, DEC-1. It is an open question, so the ADR comes before WI-2.                                                                                            | Assumption: the PRD came first in this session   |

## Changelog

| Date       | Author             | Change                                         |
| ---------- | ------------------ | ---------------------------------------------- |
| 2026-12-07 | Joe Gaudet (agent) | First draft, from the interview of 2026-12-07. |

The `prd` skill of skillsaw wrote this page. The HTML in this file is the source of truth. The diagrams are the Mermaid sources in it.
