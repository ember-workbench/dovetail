// Collaboration, carets, per-user undo, version history, comment threads and activity events
// for Tiptap 3, on any `DocEngine` with a binding (ADR 0013).
import { Extension } from '@tiptap/core'
import type { Editor, JSONContent } from '@tiptap/core'
import { requireCapability } from '@dovetail-ts/crdt'
import type { DocHandle, EngineCapabilities, Version } from '@dovetail-ts/crdt'
import type { DovetailUser, EditorBinding } from './binding'
import { marksKey, marksPlugin } from './marks'
import { createThreads } from './threads'
import { createVersions, RESTORE } from './versions'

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

// shortcut: one `edited` event a minute at most; make it an option when a feed needs other rates.
const EDITED_INTERVAL = 60_000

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
  const { threads, listAt } = createThreads({
    handle,
    binding,
    user,
    newId,
    at,
    emit,
    attached,
  })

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
      view?.dispatch(view.state.tr.setMeta(marksKey, true))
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
      return [marksPlugin(binding, listAt)]
    },

    onBeforeCreate() {
      // `create` comes after a timeout, so take the editor before it.
      editor = this.editor
      if (!capabilities.commentAnchors) return
      // A thread change of a peer has no editor transaction, so draw the threads again.
      stopRefresh = threads.subscribe(redraw)
    },

    onDestroy() {
      stopRefresh()
      editor = null
    },

    onTransaction({ transaction }) {
      if (editor && marksKey.getState(editor.state)) redraw()
      if (
        !transaction.docChanged ||
        binding.isRemote(transaction) ||
        transaction.getMeta(RESTORE)
      ) {
        return
      }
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

    threads,

    versions: createVersions({ handle, binding, user, field, emit, attached }),
  }
}
