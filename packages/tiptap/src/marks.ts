// The marks of the open comment threads in the editor.
import { Plugin, PluginKey } from '@tiptap/pm/state'
import type { EditorState } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import type { EditorBinding } from './binding'
import type { DocThreads } from './threads'

/** Null: take the marks from the anchors. A transaction with this meta sets it. */
export const marksKey = new PluginKey<DecorationSet | null>('dovetailComments')

/** The marks of the open threads, at the anchors of `state`. */
const drawMarks = (state: EditorState, listAt: DocThreads['listAt']) =>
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

/** The plugin that marks the open threads of `listAt`. */
export function marksPlugin(binding: EditorBinding, listAt: DocThreads['listAt']): Plugin {
  return new Plugin({
    key: marksKey,
    // The engine gets a local edit after the editor draws it, so the anchors are not on their text
    // yet. The marks thus follow the edit itself, and the Dovetail extension draws them again when
    // the engine has the edit. Null stays when there is no mark, so a set says that it must do so,
    // also when the edit replaced the text of each mark.
    state: {
      init: () => null,
      apply(tr, marks: DecorationSet | null, old) {
        if (binding.isRemote(tr) || tr.getMeta(marksKey)) return null
        if (!tr.docChanged) return marks
        const before = marks ?? drawMarks(old, listAt)
        return marks || before.find().length ? before.map(tr.mapping, tr.doc) : null
      },
    },
    props: {
      // shortcut: resolves each anchor on each render; cache the set for many threads.
      decorations: state => marksKey.getState(state) ?? drawMarks(state, listAt),
    },
  })
}
