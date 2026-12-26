// The Yjs binding. It uses the Tiptap extensions on `@tiptap/y-tiptap` (ADR 0013).
import type { AnyExtension } from '@tiptap/core'
import Collaboration from '@tiptap/extension-collaboration'
import CollaborationCaret from '@tiptap/extension-collaboration-caret'
import type { EditorState } from '@tiptap/pm/state'
import type { DecorationAttrs } from '@tiptap/pm/view'
import {
  absolutePositionToRelativePosition,
  relativePositionToAbsolutePosition,
  yXmlFragmentToProseMirrorRootNode,
  ySyncPluginKey,
} from '@tiptap/y-tiptap'
import * as Y from 'yjs'
import { YjsDocHandle } from '@dovetail-ts/crdt-yjs'
import type { DocHandle } from '@dovetail-ts/crdt'
import type { EditorBinding } from './binding'

function yjsHandle(handle: DocHandle): YjsDocHandle {
  if (handle instanceof YjsDocHandle) return handle
  throw new Error(`The yjs binding needs a document of @dovetail-ts/crdt-yjs.`)
}

/** The Yjs state of the editor, or null before the first render. */
function syncState(state: EditorState) {
  const sync = ySyncPluginKey.getState(state)
  return sync?.binding ? { doc: sync.doc, type: sync.type, mapping: sync.binding.mapping } : null
}

const defaults = CollaborationCaret.options

/** The caret of a peer, as the default of `CollaborationCaret` draws it, with test ids. */
function caret(user: Record<string, unknown>): HTMLElement {
  const element = defaults.render(user)
  element.setAttribute('data-test-dovetail-caret', '')
  element.firstElementChild?.setAttribute('data-test-dovetail-caret-label', '')
  return element
}

/** The selection of a peer, as the default of `CollaborationCaret` draws it, with a test id. */
function selection(user: Record<string, unknown>): DecorationAttrs {
  const attrs = defaults.selectionRender(user)
  return Object.keys(attrs).length > 0 ? { ...attrs, 'data-test-dovetail-selection': '' } : attrs
}

/** The binding of `@dovetail-ts/crdt-yjs` documents. */
export const yjsBinding: EditorBinding = {
  engine: 'yjs',

  extensions({ handle, field, user, cursors }) {
    const { doc, yAwareness } = yjsHandle(handle)
    const extensions: AnyExtension[] = [Collaboration.configure({ document: doc, field })]
    if (cursors) {
      extensions.push(
        CollaborationCaret.configure({
          provider: { awareness: yAwareness },
          user: { ...user },
          render: caret,
          selectionRender: selection,
        }),
      )
    }
    return extensions
  },

  anchor(state, pos) {
    const sync = syncState(state)
    if (!sync) throw new Error('The editor has no Yjs content yet.')
    const { type, mapping } = sync
    return Y.relativePositionToJSON(absolutePositionToRelativePosition(pos, type, mapping))
  },

  resolve(state, anchor) {
    const sync = syncState(state)
    if (!sync) return null
    const { doc, type, mapping } = sync
    try {
      const position = Y.createRelativePositionFromJSON(anchor)
      return relativePositionToAbsolutePosition(doc, type, position, mapping)
    } catch {
      // A peer wrote the anchor, so it can be any JSON.
      return null
    }
  },

  content(handle, field, schema) {
    const fragment = yjsHandle(handle).doc.getXmlFragment(field)
    return yXmlFragmentToProseMirrorRootNode(fragment, schema).toJSON()
  },

  isRemote(transaction) {
    return transaction.getMeta(ySyncPluginKey)?.isChangeOrigin === true
  },
}
