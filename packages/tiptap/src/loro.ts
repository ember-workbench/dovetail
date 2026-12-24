// The Loro binding. It uses the ProseMirror plugins of `loro-prosemirror` (ADR 0014).
import { Extension } from '@tiptap/core'
import type { Node } from '@tiptap/pm/model'
import type { EditorState } from '@tiptap/pm/state'
import { Cursor, LoroList, LoroText, UndoManager } from 'loro-crdt'
import type { ContainerID, LoroDoc, PeerID } from 'loro-crdt'
import {
  CHILDREN_KEY,
  createNodeFromLoroObj,
  CursorEphemeralStore,
  LoroEphemeralCursorPlugin,
  LoroSyncPlugin,
  loroSyncPluginKey,
  LoroUndoPlugin,
  redo,
  undo,
} from 'loro-prosemirror'
import type { LoroDocType, LoroNode, LoroNodeMapping } from 'loro-prosemirror'
import { LoroDocHandle } from '@dovetail-ts/crdt-loro'
import type { DocHandle, JsonValue } from '@dovetail-ts/crdt'
import type { EditorBinding } from './binding'

function loroHandle(handle: DocHandle): LoroDocHandle {
  if (handle instanceof LoroDocHandle) return handle
  throw new Error('The loro binding needs a document of @dovetail-ts/crdt-loro.')
}

/** The Loro state of the editor, or null before the plugin starts. */
function syncState(state: EditorState) {
  const sync = loroSyncPluginKey.getState(state)
  return sync?.mapping.size ? { doc: sync.doc, mapping: sync.mapping } : null
}

/** The awareness field of the Loro carets: the bytes of a `CursorEphemeralStore` update. */
const CURSOR_FIELD = 'loroCursor'

/**
 * A hex color: `#rgb`, `#rgba`, `#rrggbb` or `#rrggbbaa`. It is the rule of `isHexColor` of
 * `@dovetail-ts/core`. This package does not depend on core, so it has its own copy.
 */
const HEX_COLOR = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i

/** The color of a caret when the color of the peer is not a hex color. */
const FALLBACK_COLOR = '#6b7280'

/**
 * The caret of a peer, as `loro-prosemirror` draws it. The color and the name come from the
 * peer, so they are not trusted: the color must be a hex color, and the DOM properties take
 * the values, not a style string.
 */
function caret(store: CursorEphemeralStore, peer: PeerID): HTMLElement {
  const user = store.getAll()[peer]?.user
  const color =
    typeof user?.color === 'string' && HEX_COLOR.test(user.color) ? user.color : FALLBACK_COLOR
  const element = document.createElement('span')
  element.classList.add('ProseMirror-loro-cursor')
  element.setAttribute('data-test-dovetail-caret', '')
  element.style.borderColor = color
  const label = document.createElement('div')
  label.setAttribute('data-test-dovetail-caret-label', '')
  label.style.backgroundColor = color
  label.textContent = user?.name ?? peer.slice(0, 6)
  // The word joiners keep the caret on the line of the text.
  element.append('\u2060', label, '\u2060')
  return element
}

/**
 * Puts the carets of a peer in the store. A peer sent the bytes, and one cursor that is not valid
 * in the store stops the drawing of all carets. So a store of its own reads them first.
 */
function applyCarets(store: CursorEphemeralStore, value: JsonValue | undefined): void {
  if (!Array.isArray(value)) return
  const bytes = Uint8Array.from(value.filter(byte => typeof byte === 'number'))
  if (bytes.length !== value.length) return
  const check = new CursorEphemeralStore('0')
  try {
    check.apply(bytes)
    check.getAll()
  } catch {
    return
  } finally {
    check.destroy()
  }
  store.apply(bytes)
}

/** The binding of `@dovetail-ts/crdt-loro` documents. */
export const loroBinding: EditorBinding = {
  engine: 'loro',

  extensions({ handle, field, user, cursors }) {
    const { doc, awareness } = loroHandle(handle)
    // The plugins take a document of the `doc` root map. The binding gives them the map `field`.
    const loroDoc = doc as unknown as LoroDocType
    const containerId = doc.getMap(field).id
    const store = new CursorEphemeralStore(doc.peerIdStr)
    const stops: (() => void)[] = []

    return [
      Extension.create({
        name: 'loroCollaboration',

        addProseMirrorPlugins() {
          // The undo of this user. It does not undo the threads and versions (`dovetail:` maps).
          const undoManager = new UndoManager(doc, { excludeOriginPrefixes: ['dovetail:'] })
          const plugins = [
            LoroSyncPlugin({ doc: loroDoc, containerId }),
            LoroUndoPlugin({ doc, undoManager }),
          ]
          if (cursors) {
            plugins.push(
              LoroEphemeralCursorPlugin(store, {
                user: { name: user.name, color: user.color },
                createCursor: peer => caret(store, peer),
                // The default of `loro-prosemirror`, with a test id.
                createSelection: peer => ({
                  class: 'loro-selection',
                  'data-peer': peer,
                  'data-test-dovetail-selection': '',
                  style: 'background-color: rgba(228, 208, 102, 0.5)',
                }),
              }),
            )
          }
          return plugins
        },

        addCommands() {
          return {
            // The Loro plugins dispatch the change, so Tiptap must not dispatch its transaction.
            undo:
              () =>
              ({ state, tr, dispatch }) => {
                tr.setMeta('preventDispatch', true)
                return undo(state, dispatch)
              },
            redo:
              () =>
              ({ state, tr, dispatch }) => {
                tr.setMeta('preventDispatch', true)
                return redo(state, dispatch)
              },
          }
        },

        addKeyboardShortcuts() {
          return {
            'Mod-z': () => this.editor.commands.undo(),
            'Shift-Mod-z': () => this.editor.commands.redo(),
            'Mod-y': () => this.editor.commands.redo(),
          }
        },

        onCreate() {
          if (!cursors) return
          // Dovetail awareness carries JSON, so the carets go in it as the bytes of the store.
          awareness.setLocalStateField('user', { ...user })
          stops.push(
            store.subscribeLocalUpdates(bytes =>
              awareness.setLocalStateField(CURSOR_FIELD, [...bytes]),
            ),
            awareness.onChange(change => {
              if (change.local) return
              const states = awareness.getStates()
              for (const id of [...change.added, ...change.updated])
                applyCarets(store, states.get(id)?.[CURSOR_FIELD])
            }),
          )
          // The peers that were there before the editor.
          for (const [id, state] of awareness.getStates())
            if (id !== awareness.clientId) applyCarets(store, state[CURSOR_FIELD])
        },

        onDestroy() {
          for (const stop of stops.splice(0)) stop()
          store.destroy()
        },
      }),
    ]
  },

  anchor(state, pos) {
    const sync = syncState(state)
    if (!sync) throw new Error('The editor has no Loro content yet.')
    const cursor = absolutePositionToCursor(state.doc, pos, sync.doc, sync.mapping)
    if (!cursor) throw new Error(`No Loro position for ${pos}.`)
    return [...cursor.encode()]
  },

  resolve(state, anchor) {
    const sync = syncState(state)
    if (!sync || !Array.isArray(anchor)) return null
    const bytes = Uint8Array.from(anchor.filter((byte): byte is number => typeof byte === 'number'))
    try {
      return cursorToAbsolutePosition(Cursor.decode(bytes), sync.doc, sync.mapping)
    } catch {
      // A peer wrote the anchor, so the bytes can be no cursor.
      return null
    }
  },

  content(handle, field, schema) {
    const { doc } = loroHandle(handle)
    return createNodeFromLoroObj(
      schema,
      doc.getMap(field) as unknown as LoroNode,
      new Map(),
    ).toJSON()
  },

  isRemote(transaction) {
    const meta = transaction.getMeta(loroSyncPluginKey) as { type?: string } | undefined
    return meta?.type === 'non-local-updates' || meta?.type === 'update-state'
  },
}

// The two functions below come from `loro-prosemirror` 0.4.4 (`src/cursor/common.ts`, MIT
// license). The package does not export them. One change: a block can have more than one text, as
// with a line break, so a position after the first text is in a later one.

function containerOf(mapping: LoroNodeMapping, node: Node): ContainerID | undefined {
  for (const [id, value] of mapping) if (value === node) return id
  return undefined
}

function absolutePositionToCursor(
  root: Node,
  pos: number,
  doc: LoroDoc,
  mapping: LoroNodeMapping,
): Cursor | undefined {
  const resolved = root.resolve(pos)
  const id = containerOf(mapping, resolved.node(resolved.depth))
  if (!id) return undefined
  const children = (doc.getMap(id) as unknown as LoroNode).get(CHILDREN_KEY)
  return children.length === 0
    ? children.getCursor(0)
    : cursorInTexts(children, resolved.parentOffset)
}

/** The cursor at `offset` in the texts of a block. An embed (an image or a rule) takes one position. */
function cursorInTexts(children: LoroList, offset: number): Cursor | undefined {
  let index = offset
  for (const child of children.toArray()) {
    if (child instanceof LoroText) {
      if (index <= child.length) return child.getCursor(index)
      index -= child.length
    } else if (index > 0) index -= 1
  }
  return undefined
}

/** A container, the node that has it, and the position of the cursor in the container. */
interface Place {
  target: ContainerID
  node: LoroNode | undefined
  index: number
}

/** The place of a cursor in the document, or null when its text or its block is gone. */
function placeOf(cursor: Cursor, doc: LoroDoc): Place | null {
  const containerId = cursor.containerId()
  if (containerId.endsWith('List')) {
    const list = doc.getContainerById(containerId)
    const parent = list instanceof LoroList && !list.isDeleted() ? list.parent() : undefined
    if (!parent) return null
    return { target: parent.id, node: nodeAbove(parent), index: 0 }
  }
  const position = doc.getCursorPos(cursor)
  if (!position) return null
  const text = doc.getText(containerId)
  if (text.isDeleted()) return null
  return { target: text.id, node: nodeAbove(text), index: position.offset - 1 }
}

/** The node that has `container` in its children. */
const nodeAbove = (container: Pick<LoroNode, 'parent'>) =>
  container.parent()?.parent() as LoroNode | undefined

/** The size of the children of `node` before `target`, or null when the editor does not have one. */
function sizeBefore(node: LoroNode, target: ContainerID, mapping: LoroNodeMapping): number | null {
  const children = node.get(CHILDREN_KEY)
  if (!(children instanceof LoroList)) return null
  let size = 0
  for (const child of children.toArray() as LoroNode[]) {
    if (child.id === target) break
    const mapped = mapping.get(child.id)
    if (mapped === undefined) return null
    for (const each of Array.isArray(mapped) ? mapped : [mapped]) size += each.nodeSize
  }
  return size
}

function cursorToAbsolutePosition(
  cursor: Cursor,
  doc: LoroDoc,
  mapping: LoroNodeMapping,
): number | null {
  const place = placeOf(cursor, doc)
  if (!place) return null
  let { target, node, index } = place
  while (node) {
    const size = sizeBefore(node, target, mapping)
    if (size === null) return null
    index += size + 1
    target = node.id
    node = nodeAbove(node)
  }
  return index
}
