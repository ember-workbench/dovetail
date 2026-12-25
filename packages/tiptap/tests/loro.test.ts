// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import userEvent from '@testing-library/user-event'
import { configure, testId } from '@harnessed-ts/core'
import { dom } from '@harnessed-ts/dom'
import '@harnessed-ts/should/register'
import { TiptapEditorHarness } from '@dovetail-ts/test-support'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { CursorEphemeralStore } from 'loro-prosemirror'
import type { DocHandle, JsonValue } from '@dovetail-ts/crdt'
import { loroEngine } from '@dovetail-ts/crdt-loro'
import type { LoroDocHandle } from '@dovetail-ts/crdt-loro'
import { createDovetail } from '../src/index.ts'
import type { ActivityEvent, Dovetail } from '../src/index.ts'
import { loroBinding } from '../src/loro.ts'

// The Dovetail extension marks its carets, selections and comments with `data-test-*`.
configure({ testIdAttribute: 'data-test-*' })

const REMOTE = 'remote'
const ANN = { id: 'u1', name: 'Ann', color: '#ff0000' }
const BOB = { id: 'u2', name: 'Bob', color: '#0000ff' }
const cleanups: (() => void)[] = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

/** The Loro plugins start and draw after a timeout. */
const tick = () => new Promise(resolve => setTimeout(resolve, 0))

/** Sends the updates and the awareness of `a` to `b`, and back. */
function pipe(a: DocHandle, b: DocHandle): void {
  for (const [from, to, session] of [
    [a, b, 's-a'],
    [b, a, 's-b'],
  ] as const) {
    from.onUpdate((update, origin) => {
      if (origin !== REMOTE) to.applyUpdate(update, REMOTE)
    })
    from.awareness.onChange(change => {
      if (change.local) to.awareness.applyRemoteState(session, from.awareness.getLocalState())
    })
  }
}

interface Pane {
  editor: Editor
  dovetail: Dovetail
  handle: LoroDocHandle
  events: ActivityEvent[]
  /** The harness of the editor. */
  screen: TiptapEditorHarness
}

let now = 0
beforeEach(() => {
  now = Date.parse('2026-12-03T10:00:00.000Z')
})

async function pane(handle: LoroDocHandle, user: typeof ANN): Promise<Pane> {
  const events: ActivityEvent[] = []
  const dovetail = createDovetail({
    handle,
    binding: loroBinding,
    user,
    now: () => now,
    onActivity: event => events.push(event),
  })
  const element = document.createElement('div')
  element.setAttribute(`data-test-editor-${user.id}`, '')
  document.body.append(element)
  const editor = new Editor({
    element,
    extensions: [StarterKit.configure({ undoRedo: false }), dovetail.extension],
  })
  cleanups.push(() => {
    editor.destroy()
    element.remove()
    handle.destroy()
  })
  await tick()
  const screen = TiptapEditorHarness.at(
    dom({ user: userEvent.setup() }),
    testId(`editor-${user.id}`),
  )
  return { editor, dovetail, handle, events, screen }
}

/**
 * Two editors on one document. B starts from the snapshot of A after A starts: two empty
 * documents that start the root of the content at the same time make two roots.
 */
async function twoPanes(first: typeof ANN = ANN): Promise<[Pane, Pane]> {
  const engine = loroEngine({ now: () => now })
  const a = await pane(engine.create(), first)
  const handle = engine.load(a.handle.snapshot())
  pipe(a.handle, handle)
  return [a, await pane(handle, BOB)]
}

/** The position of `text` in the editor. */
function positionOf(editor: Editor, text: string): number {
  let found = -1
  editor.state.doc.descendants((node, pos) => {
    const index = node.isText ? (node.text ?? '').indexOf(text) : -1
    if (found < 0 && index >= 0) found = pos + index
  })
  if (found < 0) throw new Error(`No "${text}" in the editor.`)
  return found
}

describe('collaboration', () => {
  it('keeps the content in the Loro document, so two editors converge', async () => {
    const [a, b] = await twoPanes()
    a.editor.commands.insertContent('Hello from Ann')
    expect(b.editor.getText()).toBe('Hello from Ann')
    b.editor.commands.insertContentAt(b.editor.state.doc.content.size - 1, '. Hi Bob')
    expect(a.editor.getText()).toBe('Hello from Ann. Hi Bob')
    a.editor.commands.setContent('<h2>Title</h2><ul><li><p>one <strong>two</strong></p></li></ul>')
    expect(b.editor.getHTML()).toBe(a.editor.getHTML())
    expect(JSON.stringify(a.handle.doc.getMap('default').toJSON())).toContain('Title')
  })
})

describe('remote carets', () => {
  it('shows the caret and the selection of a peer with the name and color of the user', async () => {
    const [a, b] = await twoPanes()
    a.editor.commands.insertContent('Hello world')
    a.editor.view.focus()
    a.editor.commands.setTextSelection({ from: 1, to: 6 })
    // The caret plugin draws remote carets after a timeout.
    await tick()

    await b.screen.carets.should.eql(['Ann'])
    await b.screen.caretStyle.should.contain('border-color: rgb(255, 0, 0)')
    await b.screen.selections.should.eql(['Hello'])
    expect(b.handle.awareness.getStates().get('s-a')?.user).toEqual(ANN)
  })

  it.each([
    ['#f00', 'rgb(255, 0, 0)'],
    ['#f008', 'rgba(255, 0, 0, 0.533)'],
    ['#ff000080', 'rgba(255, 0, 0, 0.5)'],
  ])('accepts the hex color %s of a peer, as isHexColor of core', async (color, css) => {
    const [a, b] = await twoPanes({ ...ANN, color })
    a.editor.commands.insertContent('Hello world')
    a.editor.view.focus()
    a.editor.commands.setTextSelection({ from: 1, to: 6 })
    await tick()

    await b.screen.caretStyle.should.contain(`border-color: ${css}`)
  })

  it('does not put a color of a peer that is not a hex color in a style', async () => {
    const hostile = { ...ANN, color: 'red; background-image: url(https://evil.test/x.png)' }
    const [a, b] = await twoPanes(hostile)
    a.editor.commands.insertContent('Hello world')
    a.editor.view.focus()
    a.editor.commands.setTextSelection({ from: 1, to: 6 })
    await tick()

    await b.screen.carets.should.eql(['Ann'])
    await b.screen.caretStyle.should.not.match(/url\(|red/)
  })
})

describe('carets from awareness', () => {
  /** Ann with a caret, and the document of Bob with her awareness, before the editor of Bob. */
  async function annWithCaret(): Promise<[Pane, LoroDocHandle]> {
    const engine = loroEngine({ now: () => now })
    const a = await pane(engine.create(), ANN)
    const handle = engine.load(a.handle.snapshot())
    pipe(a.handle, handle)
    a.editor.commands.insertContent('Hello world')
    a.editor.view.focus()
    a.editor.commands.setTextSelection({ from: 1, to: 6 })
    await tick()
    return [a, handle]
  }

  it('shows the caret of a peer that is there before the editor', async () => {
    const [, handle] = await annWithCaret()
    const b = await pane(handle, BOB)
    await tick()
    await b.screen.carets.should.eql(['Ann'])
  })

  it('ignores cursor bytes that it cannot read, and keeps the other carets', async () => {
    const [, handle] = await annWithCaret()
    const b = await pane(handle, BOB)
    const hostile = new CursorEphemeralStore('99')
    cleanups.push(() => hostile.destroy())
    hostile.set('99', { anchor: Uint8Array.of(1, 2, 3), focus: null, user: null })
    const fields: JsonValue[] = [[], [1, 2, 3], [...hostile.encodeAll()], 'x', ['x'], null]
    for (const loroCursor of fields)
      expect(() => handle.awareness.applyRemoteState('s-x', { loroCursor })).not.toThrow()
    await tick()
    b.editor.commands.insertContentAt(1, 'Oh ')
    await b.screen.carets.should.eql(['Ann'])
  })
})

describe('per-user undo', () => {
  it('undoes only the changes of this user', async () => {
    const [a, b] = await twoPanes()
    // Bob writes first. The undo of the edit that makes the text of a paragraph removes that
    // text, also the text of peers in it (ADR 0014).
    b.editor.commands.insertContent('Bob')
    a.editor.commands.insertContentAt(1, 'Ann ')
    expect(b.editor.getText()).toBe('Ann Bob')

    expect(a.dovetail.undo()).toBe(true)
    expect(a.editor.getText()).toBe('Bob')
    expect(b.editor.getText()).toBe('Bob')
    await tick()
    expect(a.dovetail.redo()).toBe(true)
    expect(b.editor.getText()).toBe('Ann Bob')
  })

  it('does not undo a comment thread', async () => {
    const [a] = await twoPanes()
    a.editor.commands.insertContent('Some text')
    a.editor.commands.setTextSelection({ from: 1, to: 5 })
    a.dovetail.threads.create('Look')
    expect(a.dovetail.undo()).toBe(true)
    expect(a.editor.getText()).toBe('')
    expect(a.dovetail.threads.list()).toHaveLength(1)
  })
})

describe('version history', () => {
  it('makes versions, lists them on each peer, previews and restores', async () => {
    const [a, b] = await twoPanes()
    a.editor.commands.insertContent('First draft')
    const v1 = a.dovetail.versions.create('Draft')
    expect(b.dovetail.versions.list()).toEqual([
      { id: v1.id, name: 'Draft', createdAt: '2026-12-03T10:00:00.000Z', by: 'u1' },
    ])

    b.editor.commands.setContent('<p>Second take</p>')
    expect(a.editor.getText()).toBe('Second take')

    expect(b.dovetail.versions.preview(v1.id)).toEqual({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'First draft' }] }],
    })
    expect(b.editor.getText()).toBe('Second take')

    b.dovetail.versions.restore(v1.id)
    expect(a.editor.getText()).toBe('First draft')
    expect(b.editor.getText()).toBe('First draft')
    expect(b.events.map(event => event.verb)).toContain('restored')
  })

  it('keeps the comment anchors in text that the restore does not change', async () => {
    const [a, b] = await twoPanes()
    a.editor.commands.setContent('<p>Keep this.</p><p>Old end</p>')
    const v1 = a.dovetail.versions.create()
    a.editor.commands.setTextSelection({ from: 1, to: 5 })
    const thread = a.dovetail.threads.create('Keep?')
    b.editor.commands.insertContentAt(b.editor.state.doc.content.size - 1, ' and new')

    a.dovetail.versions.restore(v1.id)
    expect(b.editor.getText()).toBe('Keep this.\n\nOld end')
    const [restored] = b.dovetail.threads.list()
    expect(restored?.id).toBe(thread.id)
    expect(b.editor.state.doc.textBetween(restored?.from ?? 0, restored?.to ?? 0)).toBe('Keep')
  })
})

describe('comment threads', () => {
  it('anchors a thread on a selection, follows edits, and syncs replies and state', async () => {
    const [a, b] = await twoPanes()
    a.editor.commands.insertContent('Fix this word please')
    const from = positionOf(a.editor, 'word')
    a.editor.commands.setTextSelection({ from, to: from + 4 })
    const thread = a.dovetail.threads.create('Which word?')

    expect(b.dovetail.threads.list()).toEqual([
      {
        id: thread.id,
        from,
        to: from + 4,
        resolved: false,
        by: 'u1',
        createdAt: '2026-12-03T10:00:00.000Z',
        comments: [
          {
            id: thread.comments[0]?.id,
            threadId: thread.id,
            body: 'Which word?',
            by: 'u1',
            createdAt: '2026-12-03T10:00:00.000Z',
          },
        ],
      },
    ])
    await Promise.resolve()
    await b.screen.comments.should.eql(['word'])

    // The anchor follows an edit before it.
    b.editor.commands.insertContentAt(1, 'Please ')
    const moved = a.dovetail.threads.list()[0]
    expect(moved?.from).toBe(from + 7)
    expect(a.editor.state.doc.textBetween(moved?.from ?? 0, moved?.to ?? 0)).toBe('word')

    now += 1000
    b.dovetail.threads.reply(thread.id, 'This one')
    now += 1000
    a.dovetail.threads.reply(thread.id, 'Got it')
    expect(b.dovetail.threads.list()[0]?.comments.map(c => c.body)).toEqual([
      'Which word?',
      'This one',
      'Got it',
    ])

    b.dovetail.threads.resolve(thread.id)
    expect(a.dovetail.threads.list()[0]?.resolved).toBe(true)
    await Promise.resolve()
    await a.screen.comments.should.eql([])
    a.dovetail.threads.reopen(thread.id)
    expect(b.dovetail.threads.list()[0]?.resolved).toBe(false)
  })

  it('keeps the new content of a peer when one update has content and a thread', async () => {
    const engine = loroEngine({ now: () => now })
    const a = await pane(engine.create(), ANN)
    a.editor.commands.setContent('<p>Shared text</p>')
    const b = await pane(engine.load(a.handle.snapshot()), BOB)
    b.editor.commands.insertContentAt(b.editor.state.doc.content.size - 1, ' from Bob')

    // Apart: Ann adds a paragraph and a thread.
    a.editor.commands.insertContentAt(a.editor.state.doc.content.size, '<p>New from Ann</p>')
    a.editor.commands.setTextSelection({ from: 1, to: 7 })
    a.dovetail.threads.create('Look')

    // Together again: one update each way.
    const forB = a.handle.encodeUpdate(b.handle.encodeStateVector())
    const forA = b.handle.encodeUpdate(a.handle.encodeStateVector())
    b.handle.applyUpdate(forB, REMOTE)
    a.handle.applyUpdate(forA, REMOTE)
    await tick()

    expect(b.editor.getText()).toContain('New from Ann')
    expect(b.editor.getText()).toContain('from Bob')
    expect(a.editor.getText()).toBe(b.editor.getText())
    expect(b.dovetail.threads.list()).toHaveLength(1)
    const [thread] = b.dovetail.threads.list()
    expect(b.editor.state.doc.textBetween(thread?.from ?? 0, thread?.to ?? 0)).toBe('Shared')
  })

  it('keeps both replies that two offline users write', async () => {
    const [a, b] = await twoPanes()
    a.editor.commands.insertContent('Some text')
    a.editor.commands.setTextSelection({ from: 1, to: 5 })
    const thread = a.dovetail.threads.create('Look')
    const offline = loroEngine().load(b.handle.snapshot())
    cleanups.push(() => offline.destroy())

    a.dovetail.threads.reply(thread.id, 'From Ann')
    offline.map('dovetail:comments').set(`${thread.id}/c-bob`, {
      id: 'c-bob',
      threadId: thread.id,
      body: 'From Bob',
      by: 'u2',
      createdAt: '2026-12-03T10:00:00.000Z',
    })
    for (const peer of [a, b]) {
      peer.handle.applyUpdate(offline.encodeUpdate(peer.handle.encodeStateVector()), REMOTE)
    }

    for (const peer of [a, b]) {
      expect(
        peer.dovetail.threads
          .list()[0]
          ?.comments.map(c => c.body)
          .sort(),
      ).toEqual(['From Ann', 'From Bob', 'Look'])
    }
  })
})

describe('comment marks', () => {
  it('mark the text after a line break', async () => {
    const [a, b] = await twoPanes()
    a.editor.commands.setContent('<p>one<br>two three</p>')
    const from = positionOf(a.editor, 'two')
    a.editor.commands.setTextSelection({ from, to: from + 3 })
    a.dovetail.threads.create('Two?')
    await tick()
    await a.screen.comments.should.eql(['two'])
    await b.screen.comments.should.eql(['two'])
  })

  it('stay on their text while this user types before it, in it and after it', async () => {
    const [a, b] = await twoPanes()
    a.editor.commands.insertContent('Fix this word please')
    const from = positionOf(a.editor, 'word')
    a.editor.commands.setTextSelection({ from, to: from + 4 })
    a.dovetail.threads.create('Which word?')
    await new Promise(resolve => setTimeout(resolve, 0))

    a.editor.commands.insertContentAt(1, 'A')
    await a.screen.comments.should.eql(['word'])
    a.editor.commands.insertContentAt(1, 'B')
    await a.screen.comments.should.eql(['word'])
    await b.screen.comments.should.eql(['word'])
    a.editor.commands.insertContentAt(positionOf(a.editor, 'rd'), 'o')
    await a.screen.comments.should.eql(['woord'])
    await b.screen.comments.should.eql(['woord'])
    // The mark and the anchor agree on text that goes in at the two ends of the word.
    for (const [next, text] of [
      ['woord', 'woord'],
      [' please', 'woords'],
    ] as const) {
      a.editor.commands.insertContentAt(positionOf(a.editor, next), 's')
      await new Promise(resolve => setTimeout(resolve, 0))
      await a.screen.comments.should.eql([text])
      const [thread] = a.dovetail.threads.list()
      expect(a.editor.state.doc.textBetween(thread!.from!, thread!.to!)).toBe(text)
    }
    // Two edits in one transaction, then an edit of a peer.
    a.editor.chain().insertContentAt(1, 'C').insertContentAt(1, 'D').run()
    await a.screen.comments.should.eql(['woords'])
    b.editor.commands.insertContentAt(1, 'E')
    await a.screen.comments.should.eql(['woords'])
    await b.screen.comments.should.eql(['woords'])
    expect(a.editor.getText()).toBe(b.editor.getText())
  })

  it('come back after a local change that replaces their text', async () => {
    const [a, b] = await twoPanes()
    a.editor.commands.insertContent('Fix this word please')
    const from = positionOf(a.editor, 'word')
    a.editor.commands.setTextSelection({ from, to: from + 4 })
    a.dovetail.threads.create('Which word?')
    await new Promise(resolve => setTimeout(resolve, 0))
    const version = a.dovetail.versions.create('One')
    a.editor.commands.insertContentAt(1, 'A')
    await new Promise(resolve => setTimeout(resolve, 0))

    a.dovetail.versions.restore(version.id)
    await a.screen.comments.should.eql(['word'])
    await b.screen.comments.should.eql(['word'])
    // The same text in the place of the old text: the engine keeps the anchors.
    const range = { from: positionOf(a.editor, 'this'), to: positionOf(a.editor, 'please') }
    a.editor.commands.insertContentAt(range, 'this word ')
    await a.screen.comments.should.eql(['word'])
    a.editor.commands.insertContentAt(1, 'B')
    await a.screen.comments.should.eql(['word'])
  })
})

describe('comment edit and remove', () => {
  /** A thread of Ann on "word", with a reply of Bob one second later. */
  function discussion(a: Pane, b: Pane) {
    a.editor.commands.insertContent('Fix this word please')
    const from = positionOf(a.editor, 'word')
    a.editor.commands.setTextSelection({ from, to: from + 4 })
    const thread = a.dovetail.threads.create('Which word?')
    now += 1000
    const reply = b.dovetail.threads.reply(thread.id, 'This one')
    return { thread, first: thread.comments[0]!, reply }
  }

  it('edits the body of a comment, and each peer gets the body and the edit time', async () => {
    const [a, b] = await twoPanes()
    const { first, reply } = discussion(a, b)
    now += 1000
    const edited = a.dovetail.threads.edit(first.id, 'Which word here?')

    expect(edited).toEqual({
      ...first,
      body: 'Which word here?',
      editedAt: '2026-12-03T10:00:02.000Z',
    })
    expect(b.dovetail.threads.list()[0]?.comments).toEqual([edited, reply])
  })

  it('removes a comment but keeps its record, so the replies keep their place', async () => {
    const [a, b] = await twoPanes()
    const { first, reply } = discussion(a, b)
    a.dovetail.threads.remove(first.id)

    expect(b.dovetail.threads.list()[0]?.comments).toEqual([
      { ...first, body: '', deleted: true },
      reply,
    ])
    expect(() => b.dovetail.threads.edit(first.id, 'Back')).toThrow(
      `The comment "${first.id}" is removed.`,
    )
  })

  it('removes a thread and its comments, and the editors stop marking it', async () => {
    const [a, b] = await twoPanes()
    const { thread } = discussion(a, b)
    await Promise.resolve()
    await a.screen.comments.should.eql(['word'])

    b.dovetail.threads.removeThread(thread.id)
    expect(a.dovetail.threads.list()).toEqual([])
    const stored = a.handle.map('dovetail:comments').entries()
    expect(stored.map(([, comment]) => comment)).toEqual([
      expect.objectContaining({ body: '', deleted: true }),
      expect.objectContaining({ body: '', deleted: true }),
    ])
    await Promise.resolve()
    await a.screen.comments.should.eql([])
    expect(() => a.dovetail.threads.resolve(thread.id)).toThrow(
      `No thread "${thread.id}" in this document.`,
    )
  })

  it('refuses a comment that is not in the document', async () => {
    const [a] = await twoPanes()
    expect(() => a.dovetail.threads.edit('nope', 'Body')).toThrow(
      'No comment "nope" in this document.',
    )
    expect(() => a.dovetail.threads.remove('nope')).toThrow('No comment "nope" in this document.')
  })

  it('keeps the edits and the reply that two offline users write at the same time', async () => {
    const engine = loroEngine({ now: () => now })
    const a = await pane(engine.create(), ANN)
    a.editor.commands.insertContent('Some text')
    a.editor.commands.setTextSelection({ from: 1, to: 5 })
    const thread = a.dovetail.threads.create('Look')
    const second = a.dovetail.threads.reply(thread.id, 'Second')
    const b = await pane(engine.load(a.handle.snapshot()), BOB)

    // Apart: Ann edits the first comment. Bob edits the second comment and replies.
    a.dovetail.threads.edit(thread.comments[0]!.id, 'Look here')
    b.dovetail.threads.edit(second.id, 'Second, edited')
    b.dovetail.threads.reply(thread.id, 'From Bob')
    a.handle.applyUpdate(b.handle.encodeUpdate(a.handle.encodeStateVector()), REMOTE)
    b.handle.applyUpdate(a.handle.encodeUpdate(b.handle.encodeStateVector()), REMOTE)
    await tick()

    for (const peer of [a, b]) {
      expect(
        peer.dovetail.threads
          .list()[0]
          ?.comments.map(c => c.body)
          .sort(),
      ).toEqual(['From Bob', 'Look here', 'Second, edited'])
    }
  })

  it('reports an edit and each remove as an activity event of the local user', async () => {
    const [a, b] = await twoPanes()
    const { thread, first, reply } = discussion(a, b)
    a.events.splice(0)
    a.dovetail.threads.edit(first.id, 'Edited')
    a.dovetail.threads.remove(reply.id)
    // A comment that is removed already does not change, and makes no event.
    a.dovetail.threads.remove(reply.id)
    a.dovetail.threads.removeThread(thread.id)

    const at = { actor: 'u1', createdAt: '2026-12-03T10:00:01.000Z', threadId: thread.id }
    expect(a.events).toEqual([
      { verb: 'comment-edited', ...at, commentId: first.id },
      { verb: 'comment-removed', ...at, commentId: reply.id },
      { verb: 'thread-removed', ...at },
    ])
    expect(b.events.map(event => event.verb)).toEqual(['commented'])
  })
})

/** Records that a peer with other code can write in the shared maps. */
const BAD_THREADS: Record<string, JsonValue> = {
  't-1': { id: 't-1', anchor: { from: null, to: null } },
  't-2': { id: 't-2', by: 'u9', createdAt: 5, anchor: { from: null, to: null } },
  't-3': { id: 't-3', by: 'u9', createdAt: '2026-12-03T10:00:00.000Z', anchor: null },
  't-4': { id: 4, by: 'u9', createdAt: '2026-12-03T10:00:00.000Z', anchor: {} },
}

describe('records of a peer with other code', () => {
  it('skips a thread or a comment without its fields, and the editor still works', async () => {
    const [a, b] = await twoPanes()
    a.editor.commands.insertContent('Fix this word please')
    a.editor.commands.setTextSelection({ from: 1, to: 4 })
    const thread = a.dovetail.threads.create('Look')
    for (const [key, value] of Object.entries(BAD_THREADS))
      a.handle.map('dovetail:threads').set(key, value)
    const comment = { threadId: thread.id, by: 'u9', createdAt: '2026-12-03T10:00:00.000Z' }
    const comments = a.handle.map('dovetail:comments')
    comments.set('c-1', { ...comment, id: 'c-1' })
    comments.set('c-2', { ...comment, id: 'c-2', body: 'Hi', createdAt: null })
    comments.set('c-3', 'text')
    await Promise.resolve()

    expect(b.dovetail.threads.list()).toEqual([thread])
    b.editor.commands.insertContentAt(b.editor.state.doc.content.size - 1, '!')
    expect(a.editor.getText()).toBe('Fix this word please!')
    await Promise.resolve()
    await b.screen.comments.should.eql(['Fix'])
  })

  it('gives null for an anchor that it cannot read', async () => {
    const [a, b] = await twoPanes()
    a.editor.commands.insertContent('Text')
    const thread = { by: 'u9', createdAt: '2026-12-03T10:00:00.000Z', resolved: false }
    const anchors: JsonValue[] = [null, 'x', 7, {}, [], [1, 2, 3], { type: 5 }, { item: 'x' }]
    for (const [i, from] of anchors.entries())
      a.handle
        .map('dovetail:threads')
        .set(`t-${i}`, { ...thread, id: `t-${i}`, anchor: { from, to: from } })
    await Promise.resolve()
    expect(b.dovetail.threads.list().map(({ from, to }) => [from, to])).toEqual(
      anchors.map(() => [null, null]),
    )
    await b.screen.comments.should.eql([])
  })

  it('refuses a reply to a thread that is not in the document', async () => {
    const [a, b] = await twoPanes()
    a.editor.commands.insertContent('Some text')
    a.editor.commands.setTextSelection({ from: 1, to: 5 })
    const { id } = a.dovetail.threads.create('Look')
    a.dovetail.threads.removeThread(id)
    for (const gone of [id, 'nope'])
      expect(() => b.dovetail.threads.reply(gone, 'Late')).toThrow(
        `No thread "${gone}" in this document.`,
      )
    expect(a.handle.map('dovetail:comments').entries()).toHaveLength(1)
    expect(b.events).toEqual([])
  })
})

describe('activity events', () => {
  it('reports local edits once per interval, comments and restores, but not remote edits', async () => {
    const [a, b] = await twoPanes()
    a.editor.commands.insertContent('One')
    a.editor.commands.insertContent(' two')
    const version = a.dovetail.versions.create()
    a.editor.commands.setTextSelection({ from: 1, to: 4 })
    const thread = a.dovetail.threads.create('Note')
    a.dovetail.versions.restore(version.id)

    expect(a.events).toEqual([
      { verb: 'edited', actor: 'u1', createdAt: '2026-12-03T10:00:00.000Z' },
      {
        verb: 'commented',
        actor: 'u1',
        createdAt: '2026-12-03T10:00:00.000Z',
        threadId: thread.id,
        commentId: thread.comments[0]?.id,
      },
      {
        verb: 'restored',
        actor: 'u1',
        createdAt: '2026-12-03T10:00:00.000Z',
        versionId: version.id,
      },
    ])
    expect(b.events).toEqual([])
  })
})

describe('the binding', () => {
  /** What `resolve` gives for the anchor of each position, or 'none' when there is no anchor. */
  function resolved(editor: Editor, anchors: (JsonValue | undefined)[]): unknown[] {
    return anchors.map(anchor =>
      anchor === undefined ? 'none' : loroBinding.resolve(editor.state, anchor),
    )
  }
  function anchorsOf(editor: Editor): (JsonValue | undefined)[] {
    return Array.from({ length: editor.state.doc.content.size + 1 }, (_, pos) => {
      try {
        return loroBinding.anchor(editor.state, pos)
      } catch {
        return undefined
      }
    })
  }

  it('finds each position of a text in blocks, lists, marks and empty blocks', async () => {
    const a = await pane(loroEngine().create(), ANN)
    a.editor.commands.setContent(
      '<h2>Hi</h2><p></p><ul><li><p>a<strong>b</strong></p><ul><li><p>c</p></li></ul></li></ul><hr><p>x<br>y</p>',
    )
    await tick()
    const anchors = anchorsOf(a.editor)
    expect(resolved(a.editor, anchors)).toMatchInlineSnapshot(`
      [
        "none",
        1,
        2,
        3,
        "none",
        5,
        "none",
        "none",
        "none",
        9,
        10,
        11,
        "none",
        "none",
        "none",
        15,
        16,
        "none",
        "none",
        "none",
        "none",
        "none",
        "none",
        23,
        24,
        25,
        26,
        "none",
      ]
    `)

    a.editor.commands.insertContentAt(0, '<p>New</p>')
    await tick()
    expect(resolved(a.editor, anchors)).toMatchInlineSnapshot(`
      [
        "none",
        6,
        7,
        8,
        "none",
        10,
        "none",
        "none",
        "none",
        14,
        15,
        16,
        "none",
        "none",
        "none",
        20,
        21,
        "none",
        "none",
        "none",
        "none",
        "none",
        "none",
        28,
        29,
        30,
        31,
        "none",
      ]
    `)

    a.editor.commands.setContent('<p>Gone</p>')
    await tick()
    expect(resolved(a.editor, anchors)).toMatchInlineSnapshot(`
      [
        "none",
        null,
        null,
        null,
        "none",
        null,
        "none",
        "none",
        "none",
        null,
        null,
        null,
        "none",
        "none",
        "none",
        null,
        null,
        "none",
        "none",
        "none",
        "none",
        "none",
        "none",
        null,
        null,
        null,
        null,
        "none",
      ]
    `)
  })

  it('refuses a document of another engine', async () => {
    const { yjsEngine } = await import('@dovetail-ts/crdt-yjs')
    const handle = yjsEngine().create()
    cleanups.push(() => handle.destroy())
    expect(() =>
      loroBinding.extensions({ handle, field: 'default', user: ANN, cursors: false }),
    ).toThrow('The loro binding needs a document of @dovetail-ts/crdt-loro.')
  })
})
