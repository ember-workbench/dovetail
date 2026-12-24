// Collaboration, carets, per-user undo, version history, comment threads and activity events
// for Tiptap 3, on any `DocEngine` with a binding (ADR 0013).
import { Extension } from '@tiptap/core'
import type { Editor, JSONContent } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import type { EditorState } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { CapabilityError, requireCapability } from '@dovetail-ts/crdt'
import type {
  DocHandle,
  EngineCapabilities,
  JsonValue,
  SharedMap,
  Version,
} from '@dovetail-ts/crdt'
import type { DovetailUser, EditorBinding } from './binding'

export type { DovetailUser, EditorBinding } from './binding'

export interface DovetailOptions {
  /** The document of the editor, from `engine.create()` or `engine.load()`. */
  handle: DocHandle
  /** The binding of the engine of `handle`, as `yjsBinding`. */
  binding: EditorBinding
  user: DovetailUser
  /** The root type of the content. The default is `default`, as in Tiptap. */
  field?: string
  /** Receives the activity of the local user, for the activity feed. */
  onActivity?: (event: ActivityEvent) => void
  /** The clock of the dates. The default is `Date.now`. */
  now?: () => number
}

/** An action of the local user. The fields match a `notification` (verb, actor, createdAt). */
export interface ActivityEvent {
  verb:
    'edited' | 'commented' | 'comment-edited' | 'comment-removed' | 'thread-removed' | 'restored'
  /** The id of the user. */
  actor: string
  /** An ISO 8601 date-time. */
  createdAt: string
  threadId?: string
  commentId?: string
  versionId?: string
}

export interface ThreadComment {
  id: string
  threadId: string
  /** The text of the comment. It is empty when the comment is removed. */
  body: string
  by: string
  createdAt: string
  /** The ISO 8601 date-time of the last edit. Absent when nobody edited the comment. */
  editedAt?: string
  /** True when a user removed the comment. The record stays, so the replies keep their place. */
  deleted?: boolean
}

/** A comment thread. `from` and `to` are the editor positions of the anchor now, or null. */
export interface Thread {
  id: string
  from: number | null
  to: number | null
  resolved: boolean
  by: string
  createdAt: string
  /** The comments, the oldest first. The first comment starts the thread. */
  comments: ThreadComment[]
}

/** The Dovetail features of one editor. Add `extension` to the extensions of the editor. */
export interface Dovetail {
  readonly extension: Extension
  /** The features of the engine. A method of a missing feature throws a `CapabilityError`. */
  readonly capabilities: EngineCapabilities
  /** Undoes the last change of this user only. False when there is nothing to undo. */
  undo(): boolean
  redo(): boolean
  readonly threads: {
    /** The threads, the oldest first. */
    list(): Thread[]
    /** Starts a thread on the selection of the editor. */
    create(body: string): Thread
    /** Adds a comment to a thread. Throws when the thread is removed or is not in the document. */
    reply(threadId: string, body: string): ThreadComment
    /** Changes the body of a comment, and sets `editedAt`. The app checks the author. */
    edit(commentId: string, body: string): ThreadComment
    /** Removes a comment: its body becomes empty and `deleted` true. The app checks the author. */
    remove(commentId: string): void
    /**
     * Removes a thread and each of its comments. `list()` does not give the thread, and the
     * editor does not mark its anchor. The app checks the author.
     */
    removeThread(threadId: string): void
    resolve(threadId: string): void
    reopen(threadId: string): void
    /** Calls `listener` when a thread or a comment changes, here or by a peer. */
    subscribe(listener: () => void): () => void
  }
  readonly versions: {
    /** The versions, the oldest first. */
    list(): Version[]
    /** Keeps the content now as a version. */
    create(name?: string): Version
    /** The content of a version, as Tiptap JSON. The document does not change. */
    preview(id: string): JSONContent
    /** Makes the content equal to the version, as a change of this user. */
    restore(id: string): void
    subscribe(listener: () => void): () => void
  }
}

type StoredThread = {
  id: string
  anchor: { from: JsonValue; to: JsonValue }
  /** True when a user removed the thread. */
  deleted?: boolean
} & Omit<Thread, 'id' | 'from' | 'to' | 'comments'>

const RESTORE = 'dovetail:restore'
const comments = new PluginKey<DecorationSet | null>('dovetailComments')
// shortcut: one `edited` event a minute at most; make it an option when a feed needs other rates.
const EDITED_INTERVAL = 60_000

/** The entries of a shared map with a text in each of `fields`. Peers write the map, so skip others. */
function recordEntries<T>(map: SharedMap, fields: readonly string[]): [string, T][] {
  return map
    .entries()
    .filter(
      ([, value]) =>
        typeof value === 'object' &&
        value !== null &&
        !Array.isArray(value) &&
        fields.every(field => typeof value[field] === 'string'),
    )
    .map(([key, value]) => [key, value as unknown as T])
}

const threadRecords = (threads: SharedMap): StoredThread[] =>
  recordEntries<StoredThread>(threads, ['id', 'by', 'createdAt']).map(([, thread]) => thread)

const commentEntries = (comments: SharedMap) =>
  recordEntries<ThreadComment>(comments, ['id', 'threadId', 'body', 'by', 'createdAt'])

const byTime = (a: { createdAt: string; id: string }, b: { createdAt: string; id: string }) =>
  a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)

/** Makes the Dovetail features for one editor. */
export function createDovetail(options: DovetailOptions): Dovetail {
  const { handle, binding, user, field = 'default', onActivity, now = Date.now } = options
  const { engine } = handle
  requireCapability(engine, 'tiptap')
  if (binding.engine !== engine.name) {
    throw new Error(`The "${binding.engine}" binding cannot edit a "${engine.name}" document.`)
  }
  const capabilities = engine.capabilities

  let editor: Editor | null = null
  let lastEdited = -Infinity
  let count = 0
  const newId = () => `${handle.awareness.clientId}-${now().toString(36)}-${(count++).toString(36)}`
  const at = () => new Date(now()).toISOString()
  const emit = (verb: ActivityEvent['verb'], extra: Partial<ActivityEvent> = {}) =>
    onActivity?.({ verb, actor: user.id, createdAt: at(), ...extra })

  function attached(): Editor {
    if (!editor || editor.isDestroyed) throw new Error('Add dovetail.extension to an editor first.')
    return editor
  }
  function maps() {
    requireCapability(engine, 'commentAnchors')
    return { threads: handle.map('dovetail:threads'), comments: handle.map('dovetail:comments') }
  }
  function versions() {
    requireCapability(engine, 'history')
    if (!handle.versions) throw new CapabilityError(engine.name, 'history')
    return handle.versions
  }

  function listAt(state: EditorState): Thread[] {
    const { threads, comments } = maps()
    const grouped = new Map<string, ThreadComment[]>()
    for (const [, comment] of commentEntries(comments)) {
      grouped.set(comment.threadId, [...(grouped.get(comment.threadId) ?? []), comment])
    }
    return threadRecords(threads)
      .filter(thread => typeof thread.anchor === 'object' && thread.anchor !== null)
      .filter(thread => thread.deleted !== true)
      .map(({ anchor, deleted: _deleted, ...thread }) => ({
        ...thread,
        from: binding.resolve(state, anchor.from),
        to: binding.resolve(state, anchor.to),
        comments: (grouped.get(thread.id) ?? []).sort(byTime),
      }))
      .sort(byTime)
  }

  function comment(threadId: string, body: string): ThreadComment {
    const value: ThreadComment = { id: newId(), threadId, body, by: user.id, createdAt: at() }
    maps().comments.set(`${threadId}/${value.id}`, { ...value })
    emit('commented', { threadId, commentId: value.id })
    return value
  }

  /** The stored thread `threadId`. A removed thread is not in the document. */
  function storedThread(threadId: string): StoredThread {
    const stored = threadRecords(maps().threads).find(t => t.id === threadId)
    if (!stored || stored.deleted === true) {
      throw new Error(`No thread "${threadId}" in this document.`)
    }
    return stored
  }

  function setResolved(threadId: string, resolved: boolean): void {
    maps().threads.set(threadId, { ...storedThread(threadId), resolved })
  }

  /** The key and the record of the comment `commentId`. Each comment has its own key. */
  function storedComment(commentId: string): [string, ThreadComment] {
    const found = commentEntries(maps().comments).find(([, stored]) => stored.id === commentId)
    if (!found) throw new Error(`No comment "${commentId}" in this document.`)
    return found
  }

  /** Writes the key of one comment only, so a change of another comment at the same time stays. */
  function rewrite(key: string, value: ThreadComment): ThreadComment {
    maps().comments.set(key, { ...value })
    return value
  }

  function edit(commentId: string, body: string): ThreadComment {
    const [key, stored] = storedComment(commentId)
    if (stored.deleted === true) throw new Error(`The comment "${commentId}" is removed.`)
    const value = rewrite(key, { ...stored, body, editedAt: at() })
    emit('comment-edited', { threadId: value.threadId, commentId })
    return value
  }

  /** Empties the body and sets `deleted`. False when the comment is removed already. */
  function erase(key: string, stored: ThreadComment): boolean {
    if (stored.deleted === true) return false
    rewrite(key, { ...stored, body: '', deleted: true })
    return true
  }

  function remove(commentId: string): void {
    const [key, stored] = storedComment(commentId)
    if (erase(key, stored)) emit('comment-removed', { threadId: stored.threadId, commentId })
  }

  function removeThread(threadId: string): void {
    const { threads, comments } = maps()
    const stored = storedThread(threadId)
    for (const [key, value] of commentEntries(comments)) {
      if (value.threadId === threadId) erase(key, value)
    }
    threads.set(threadId, { ...stored, deleted: true })
    emit('thread-removed', { threadId })
  }

  function subscribeMaps(listener: () => void): () => void {
    const { threads, comments } = maps()
    const stops = [threads.onChange(listener), comments.onChange(listener)]
    return () => stops.forEach(stop => stop())
  }

  function preview(id: string): JSONContent {
    const version = versions().open(id)
    try {
      return binding.content(version, field, attached().schema)
    } finally {
      version.destroy()
    }
  }

  /** The marks of the open threads, at the anchors of `state`. */
  const drawMarks = (state: EditorState) =>
    DecorationSet.create(
      state.doc,
      listAt(state).flatMap(({ id, from, to, resolved }) =>
        !resolved && from !== null && to !== null && from < to
          ? [
              Decoration.inline(from, to, {
                class: 'dovetail-comment',
                'data-thread-id': id,
                'data-test-dovetail-comment': '',
              }),
            ]
          : [],
      ),
    )

  /**
   * Draws the threads again, one time for all the calls before it. It waits for the end of the
   * change of the document: a dispatch before the binding renders the remote content writes the
   * old editor content back into the document.
   */
  let queued = false
  function redraw(): void {
    if (queued) return
    queued = true
    queueMicrotask(() => {
      queued = false
      const view = editor?.isDestroyed === false ? editor.view : null
      view?.dispatch(view.state.tr.setMeta(comments, true))
    })
  }

  let stopRefresh = () => {}

  const extension = Extension.create({
    name: 'dovetail',

    addExtensions() {
      return binding.extensions({ handle, field, user, cursors: capabilities.cursors })
    },

    addProseMirrorPlugins() {
      if (!capabilities.commentAnchors) return []
      return [
        new Plugin({
          key: comments,
          // The engine gets a local edit after the editor draws it, so the anchors are not on their
          // text yet. The marks thus follow the edit itself, and `onTransaction` draws them again
          // when the engine has the edit. Null: take the marks from the anchors.
          state: {
            init: () => null,
            apply(tr, marks: DecorationSet | null, old) {
              if (binding.isRemote(tr) || tr.getMeta(comments)) return null
              return tr.docChanged ? (marks ?? drawMarks(old)).map(tr.mapping, tr.doc) : marks
            },
          },
          props: {
            // shortcut: resolves each anchor on each render; cache the set for many threads.
            decorations: state => comments.getState(state) ?? drawMarks(state),
          },
        }),
      ]
    },

    onBeforeCreate() {
      // `create` comes after a timeout, so take the editor before it.
      editor = this.editor
      if (!capabilities.commentAnchors) return
      // A thread change of a peer has no editor transaction, so draw the threads again.
      stopRefresh = subscribeMaps(redraw)
    },

    onDestroy() {
      stopRefresh()
      editor = null
    },

    onTransaction({ transaction }) {
      if (!transaction.docChanged || binding.isRemote(transaction)) return
      if (editor && comments.getState(editor.state)?.find().length) redraw()
      if (transaction.getMeta(RESTORE)) return
      if (now() - lastEdited < EDITED_INTERVAL) return
      lastEdited = now()
      emit('edited')
    },
  })

  return {
    extension,
    capabilities,

    undo: () => capabilities.undo && attached().commands.undo(),
    redo: () => capabilities.undo && attached().commands.redo(),

    threads: {
      list: () => listAt(attached().state),

      create(body) {
        const { state } = attached()
        const { threads } = maps()
        const { from, to } = state.selection
        if (from === to) throw new Error('Select the text of the thread first.')
        const thread = { id: newId(), resolved: false, by: user.id, createdAt: at() }
        const anchor = { from: binding.anchor(state, from), to: binding.anchor(state, to) }
        threads.set(thread.id, { ...thread, anchor })
        return { ...thread, from, to, comments: [comment(thread.id, body)] }
      },

      reply: (threadId, body) => comment(storedThread(threadId).id, body),
      edit,
      remove,
      removeThread,
      resolve: threadId => setResolved(threadId, true),
      reopen: threadId => setResolved(threadId, false),
      subscribe: subscribeMaps,
    },

    versions: {
      list: () => versions().list(),
      create: name => versions().create({ name, by: user.id }),
      preview,

      restore(id) {
        const content = preview(id)
        attached()
          .chain()
          .command(({ tr }) => {
            tr.setMeta(RESTORE, true)
            return true
          })
          .setContent(content)
          .run()
        emit('restored', { versionId: id })
      },

      subscribe: listener => versions().onChange(listener),
    },
  }
}
