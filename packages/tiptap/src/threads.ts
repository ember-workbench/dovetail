// The comment threads of one document: two shared maps, one of threads and one of comments.
import type { Editor } from '@tiptap/core'
import type { EditorState } from '@tiptap/pm/state'
import { requireCapability } from '@dovetail-ts/crdt'
import type { DocHandle, JsonValue, SharedMap } from '@dovetail-ts/crdt'
import type { DovetailUser, EditorBinding } from './binding'
import type { ActivityEvent, Dovetail, Thread, ThreadComment } from './index'

/** What the threads need of the Dovetail features of their editor. */
export interface ThreadHost {
  handle: DocHandle
  binding: EditorBinding
  user: DovetailUser
  newId(): string
  /** The date of now, as ISO 8601. */
  at(): string
  emit(verb: ActivityEvent['verb'], extra?: Partial<ActivityEvent>): void
  /** The editor. Throws when there is no editor. */
  attached(): Editor
}

export interface DocThreads {
  threads: Dovetail['threads']
  /** The threads, with the positions of their anchors in `state`. */
  listAt(state: EditorState): Thread[]
}

type StoredThread = {
  id: string
  anchor: { from: JsonValue; to: JsonValue }
  /** True when a user removed the thread. */
  deleted?: boolean
} & Omit<Thread, 'id' | 'from' | 'to' | 'comments'>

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

/** Makes the threads of `host.handle`. */
export function createThreads(host: ThreadHost): DocThreads {
  const { handle, binding, user, newId, at, emit, attached } = host

  function maps() {
    requireCapability(handle.engine, 'commentAnchors')
    return { threads: handle.map('dovetail:threads'), comments: handle.map('dovetail:comments') }
  }

  function listAt(state: EditorState): Thread[] {
    const { threads, comments } = maps()
    const grouped = new Map<string, ThreadComment[]>()
    for (const [, comment] of commentEntries(comments)) {
      const others = grouped.get(comment.threadId)
      if (others) others.push(comment)
      else grouped.set(comment.threadId, [comment])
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

  function create(body: string): Thread {
    const { state } = attached()
    const { threads } = maps()
    const { from, to } = state.selection
    if (from === to) throw new Error('Select the text of the thread first.')
    const thread = { id: newId(), resolved: false, by: user.id, createdAt: at() }
    const anchor = { from: binding.anchor(state, from), to: binding.anchor(state, to) }
    threads.set(thread.id, { ...thread, anchor })
    return { ...thread, from, to, comments: [comment(thread.id, body)] }
  }

  return {
    listAt,
    threads: {
      list: () => listAt(attached().state),
      create,
      reply: (threadId, body) => comment(storedThread(threadId).id, body),
      edit,
      remove,
      removeThread,
      resolve: threadId => setResolved(threadId, true),
      reopen: threadId => setResolved(threadId, false),
      subscribe: subscribeMaps,
    },
  }
}
