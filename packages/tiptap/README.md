# @dovetail-ts/tiptap

Collaboration, remote carets, per-user undo, version history, comment threads and activity
events for Tiptap 3. It works on a `DocEngine` of Dovetail that has a binding.

Part of [Dovetail](https://ember-workbench.dev/dovetail/).

## Add it to an editor

```ts
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { yjsEngine } from '@dovetail-ts/crdt-yjs'
import { createDovetail } from '@dovetail-ts/tiptap'
import { yjsBinding } from '@dovetail-ts/tiptap/yjs'

const handle = yjsEngine().create()
const dovetail = createDovetail({
  handle,
  binding: yjsBinding,
  user: { id: 'u1', name: 'Ann', color: '#ff6b00' },
  onActivity: event => feed.push(event),
})

const editor = new Editor({
  element,
  // The CRDT has its own undo, so turn off the undo of StarterKit.
  extensions: [StarterKit.configure({ undoRedo: false }), dovetail.extension],
})
```

Make one `createDovetail` for each editor. Sync `handle` with the peers through a transport (the
`doc-sync`, `doc-update` and `awareness` messages). This package does not send messages.

## The features

| Feature         | API                                                                          |
| --------------- | ---------------------------------------------------------------------------- |
| Collaboration   | The content of the editor is in the `default` root type of the document.     |
| Remote carets   | The caret and the selection of each peer, with the name and color of `user`. |
| Per-user undo   | `dovetail.undo()` and `dovetail.redo()` change only the edits of this user.  |
| Version history | `dovetail.versions`: `create`, `list`, `preview`, `restore`, `subscribe`.    |
| Comment threads | `dovetail.threads`: `create`, `reply`, `edit`, `remove`, `resolve`, ….       |
| Activity events | `onActivity` gets `edited`, `commented`, `restored` and comment events.      |

### Version history

- `versions.create(name?)` keeps the content now as a version. The versions are in the
  document, so each peer sees them.
- `versions.list()` gives the timeline, the oldest version first.
- `versions.preview(id)` gives the content of a version as Tiptap JSON. The document does not
  change. Show it in a second editor with `editable: false`.
- `versions.restore(id)` makes the content equal to the version, as an edit of this user. The
  anchors of threads in text that did not change stay.

### Comment threads

- `threads.create(body)` starts a thread on the selection of the editor. Select some text first.
- The anchor of a thread follows the edits of all users. `threads.list()` gives `from` and `to`,
  the positions of the anchor now. They are null when the editor cannot find the anchor.
- `threads.reply(id, body)`, `threads.resolve(id)` and `threads.reopen(id)` change a thread.
  Each reply has its own key in the document, so two replies at the same time both stay.
- `threads.edit(commentId, body)` changes the body of a comment, and sets its `editedAt` date.
  It gives the changed comment. An edit writes only the key of that comment, so a reply or an
  edit of another comment at the same time stays. When two users change the same comment at the
  same time, one change stays.
- `threads.remove(commentId)` removes a comment. The record stays in the thread with an empty
  `body` and `deleted: true`, so the replies keep their place. Show a removed comment as
  "Comment removed". A removed comment cannot be edited.
- `threads.removeThread(threadId)` removes a thread: it removes each comment of the thread, and
  marks the thread as removed. `threads.list()` does not give a removed thread, and the editor
  does not mark its anchor.
- A remove does not erase the old body. The history of a Loro document, and the updates that a
  server keeps, can still hold it.
- `threads.subscribe(listener)` tells you about each change, also the changes of peers.
- The editor shows each open thread with the `dovetail-comment` class and a `data-thread-id`
  attribute. Give the class a style.
- The author of a comment (`by`), and the name and color of a caret, come from the client of
  that user. They are client data, not a verified identity. A changed client can write any
  author or name. If the author must be true, make the server check it: the server
  `authorizeAwareness` hook checks the presence state, and your own server code must check the
  thread data.
- `edit`, `remove` and `removeThread` do not check the author. Any user of the document can
  call them for any comment. The author check is the job of the app: show the edit and remove
  controls only for the comments of the user, and check the changes of the thread data on the
  server. The client cannot be trusted.

### Activity events

Each event has a `verb`, an `actor` (the user id) and a `createdAt` date, as a notification has.

- `edited`: a local edit. At most one event in each minute.
- `commented`: a new thread or a reply, with `threadId` and `commentId`.
- `comment-edited`: an edit of a comment, with `threadId` and `commentId`.
- `comment-removed`: a remove of a comment, with `threadId` and `commentId`. A remove of a
  comment that is removed already makes no event.
- `thread-removed`: a remove of a thread, with `threadId`.
- `restored`: a restore of a version, with `versionId`.

Edits of peers do not make events. Each user sends the events of their own actions.

## Capabilities

`dovetail.capabilities` is the `capabilities` object of the engine. Check it before you show a
feature:

- No `tiptap`: `createDovetail` throws a `CapabilityError`.
- No `cursors`: the editor shows no remote carets.
- No `undo`: `undo()` and `redo()` do nothing and give `false`.
- No `history`: the `versions` methods throw a `CapabilityError`.
- No `commentAnchors`: the `threads` methods throw a `CapabilityError`.

## Bindings

A binding (`EditorBinding`) connects the editor to the documents of one engine. Each binding
has its own entry, so an app installs only the libraries of its engine:

| Entry                      | Binding       | Install these peer dependencies                                                                                                |
| -------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `@dovetail-ts/tiptap/yjs`  | `yjsBinding`  | `@dovetail-ts/crdt-yjs`, `yjs`, `@tiptap/y-tiptap`, `@tiptap/extension-collaboration`, `@tiptap/extension-collaboration-caret` |
| `@dovetail-ts/tiptap/loro` | `loroBinding` | `@dovetail-ts/crdt-loro`, `loro-crdt`, `loro-prosemirror`                                                                      |

The main entry `@dovetail-ts/tiptap` has no engine code. It needs only `@tiptap/core` and
`@tiptap/pm`. The engine libraries are optional peer dependencies.

- `yjsBinding` uses the Tiptap extensions `@tiptap/extension-collaboration` and
  `@tiptap/extension-collaboration-caret`, on `@tiptap/y-tiptap`.
- `loroBinding` uses the sync, undo and caret plugins of `loro-prosemirror`. Its carets have the
  `ProseMirror-loro-cursor` and `loro-selection` classes. The plugins start after a timeout, so
  wait one task before the first edit. Start a new document on one peer only, and load it on
  the other peers before they start an editor. `loro-prosemirror` imports the `prosemirror-*`
  packages, not `@tiptap/pm`: make sure that the app has one copy of each, or ProseMirror
  gives "Applying a mismatched transaction".
- Automerge has no binding: `@automerge/prosemirror` makes its own schema, and it cannot use the
  schema of a Tiptap editor. `createDovetail` gives a `CapabilityError` for an Automerge
  document.

The capability matrix is in the README of each engine package.
