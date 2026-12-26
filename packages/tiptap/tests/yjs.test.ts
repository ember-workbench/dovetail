// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import userEvent from '@testing-library/user-event'
import { configure, testId } from '@harnessed-ts/core'
import { dom } from '@harnessed-ts/dom'
import '@harnessed-ts/should/register'
import { TiptapEditorHarness } from '@dovetail-ts/test-support'
import { Editor } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import { CapabilityError } from '@dovetail-ts/crdt'
import type { DocEngine, DocHandle, JsonValue } from '@dovetail-ts/crdt'
import { yjsEngine } from '@dovetail-ts/crdt-yjs'
import type { YjsDocHandle } from '@dovetail-ts/crdt-yjs'
import { createDovetail } from '../src/index.ts'
import { yjsBinding } from '../src/yjs.ts'
import type { ActivityEvent, Dovetail } from '../src/index.ts'

// The Dovetail extension marks its carets, selections and comments with `data-test-*`.
configure({ testIdAttribute: 'data-test-*' })

const REMOTE = 'remote'
const ANN = { id: 'u1', name: 'Ann', color: '#ff0000' }
const BOB = { id: 'u2', name: 'Bob', color: '#0000ff' }
const cleanups: (() => void)[] = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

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
  handle: YjsDocHandle
  events: ActivityEvent[]
  /** The harness of the editor. */
  screen: TiptapEditorHarness
}

let now = 0
beforeEach(() => {
  now = Date.parse('2026-12-03T10:00:00.000Z')
})

function pane(handle: YjsDocHandle, user: typeof ANN): Pane {
  const events: ActivityEvent[] = []
  const dovetail = createDovetail({
    handle,
    binding: yjsBinding,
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
  const screen = TiptapEditorHarness.at(
    dom({ user: userEvent.setup() }),
    testId(`editor-${user.id}`),
  )
  return { editor, dovetail, handle, events, screen }
}

function twoPanes(): [Pane, Pane] {
  const engine = yjsEngine({ now: () => now })
  const a = engine.create()
  const b = engine.create()
  pipe(a, b)
  return [pane(a, ANN), pane(b, BOB)]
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
  it('keeps the content in the CRDT document, so two editors converge', () => {
    const [a, b] = twoPanes()
    a.editor.commands.insertContent('Hello from Ann')
    expect(b.editor.getText()).toBe('Hello from Ann')
    b.editor.commands.insertContentAt(b.editor.state.doc.content.size - 1, '. Hi Bob')
    expect(a.editor.getText()).toBe('Hello from Ann. Hi Bob')
    expect(a.handle.doc.getXmlFragment('default').toString()).toContain('Hello from Ann. Hi Bob')
  })
})

describe('remote carets', () => {
  it('shows the caret and the selection of a peer with the name and color of awareness', async () => {
    const [a, b] = twoPanes()
    a.editor.commands.insertContent('Hello world')
    a.editor.view.focus()
    a.editor.commands.setTextSelection({ from: 1, to: 6 })
    // The caret plugin draws remote carets after a timeout.
    await new Promise(resolve => setTimeout(resolve, 0))

    await b.screen.carets.should.eql(['Ann'])
    await b.screen.caretStyle.should.contain('border-color: rgb(255, 0, 0)')
    await b.screen.selections.should.eql(['Hello'])
    expect(b.handle.awareness.getStates().get('s-a')?.user).toEqual(ANN)
  })
})

describe('per-user undo', () => {
  it('undoes only the changes of this user', () => {
    const [a, b] = twoPanes()
    a.editor.commands.insertContent('Ann ')
    b.editor.commands.insertContentAt(b.editor.state.doc.content.size - 1, 'Bob')
    expect(a.editor.getText()).toBe('Ann Bob')

    expect(a.dovetail.undo()).toBe(true)
    expect(a.editor.getText()).toBe('Bob')
    expect(b.editor.getText()).toBe('Bob')
    expect(a.dovetail.redo()).toBe(true)
    expect(b.editor.getText()).toBe('Ann Bob')
  })
})

describe('version history', () => {
  it('makes versions, lists them on each peer, previews and restores', () => {
    const [a, b] = twoPanes()
    a.editor.commands.insertContent('First draft')
    const v1 = a.dovetail.versions.create('Draft')
    expect(b.dovetail.versions.list()).toEqual([
      { id: v1.id, name: 'Draft', createdAt: '2026-12-03T10:00:00.000Z', by: 'u1' },
    ])

    b.editor.commands.setContent('<p>Second take</p>')
    expect(a.editor.getText()).toBe('Second take')

    const preview = b.dovetail.versions.preview(v1.id)
    expect(preview).toEqual({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'First draft' }] }],
    })
    expect(b.editor.getText()).toBe('Second take')

    b.dovetail.versions.restore(v1.id)
    expect(a.editor.getText()).toBe('First draft')
    expect(b.editor.getText()).toBe('First draft')
    expect(b.events.map(event => event.verb)).toContain('restored')
  })

  it('keeps the comment anchors in text that the restore does not change', () => {
    const [a, b] = twoPanes()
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
    const [a, b] = twoPanes()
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
    // The editor draws the threads of a peer after the Yjs transaction.
    await Promise.resolve()
    await b.screen.comments.should.eql(['word'])

    // The anchor follows an edit before it.
    b.editor.commands.insertContentAt(1, 'Please ')
    const moved = a.dovetail.threads.list()[0]
    expect(moved?.from).toBe(from + 7)
    expect(a.editor.state.doc.textBetween(moved?.from ?? 0, moved?.to ?? 0)).toBe('word')

    // Replies from both users stay, in time order.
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

  it('keeps both replies that two offline users write', () => {
    const engine = yjsEngine({ now: () => now })
    const a = pane(engine.create(), ANN)
    const b = pane(engine.load(a.handle.snapshot()), BOB)
    a.editor.commands.insertContent('Some text')
    a.editor.commands.setTextSelection({ from: 1, to: 5 })
    const thread = a.dovetail.threads.create('Look')
    b.handle.applyUpdate(a.handle.encodeUpdate(b.handle.encodeStateVector()), REMOTE)

    a.dovetail.threads.reply(thread.id, 'From Ann')
    b.dovetail.threads.reply(thread.id, 'From Bob')
    a.handle.applyUpdate(b.handle.encodeUpdate(a.handle.encodeStateVector()), REMOTE)
    b.handle.applyUpdate(a.handle.encodeUpdate(b.handle.encodeStateVector()), REMOTE)

    for (const peer of [a, b]) {
      expect(
        peer.dovetail.threads
          .list()[0]
          ?.comments.map(c => c.body)
          .sort(),
      ).toEqual(['From Ann', 'From Bob', 'Look'])
    }
  })

  it('keeps the new content of a peer when one update has content and a thread', async () => {
    const engine = yjsEngine({ now: () => now })
    const a = pane(engine.create(), ANN)
    a.editor.commands.setContent('<p>Shared text</p>')
    const b = pane(engine.load(a.handle.snapshot()), BOB)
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
    a.handle.applyUpdate(b.handle.encodeUpdate(a.handle.encodeStateVector()), REMOTE)
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(b.editor.getText()).toContain('New from Ann')
    expect(b.editor.getText()).toContain('from Bob')
    expect(a.editor.getText()).toBe(b.editor.getText())
    expect(b.dovetail.threads.list()).toHaveLength(1)
  })

  it('needs a selection', () => {
    const [a] = twoPanes()
    expect(() => a.dovetail.threads.create('Hmm')).toThrow('Select the text of the thread first.')
  })
})

describe('comment marks', () => {
  it('stay on their text while this user types before it, in it and after it', async () => {
    const [a, b] = twoPanes()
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
      ['woord', 'swoord'],
      [' please', 'swoord'],
    ] as const) {
      a.editor.commands.insertContentAt(positionOf(a.editor, next), 's')
      await new Promise(resolve => setTimeout(resolve, 0))
      await a.screen.comments.should.eql([text])
      const [thread] = a.dovetail.threads.list()
      expect(a.editor.state.doc.textBetween(thread!.from!, thread!.to!)).toBe(text)
    }
    // Two edits in one transaction, then an edit of a peer.
    a.editor.chain().insertContentAt(1, 'C').insertContentAt(1, 'D').run()
    await a.screen.comments.should.eql(['swoord'])
    b.editor.commands.insertContentAt(1, 'E')
    await a.screen.comments.should.eql(['swoord'])
    await b.screen.comments.should.eql(['swoord'])
    expect(a.editor.getText()).toBe(b.editor.getText())
  })

  it('come back after a local change that replaces their text', async () => {
    const [a, b] = twoPanes()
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

  it('edits the body of a comment, and each peer gets the body and the edit time', () => {
    const [a, b] = twoPanes()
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

  it('removes a comment but keeps its record, so the replies keep their place', () => {
    const [a, b] = twoPanes()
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
    const [a, b] = twoPanes()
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

  it('keeps the comments of the other threads when it removes a thread', () => {
    const [a, b] = twoPanes()
    const { thread } = discussion(a, b)
    a.editor.commands.setTextSelection({ from: 1, to: 4 })
    const other = a.dovetail.threads.create('Other')
    a.dovetail.threads.removeThread(thread.id)
    expect(b.dovetail.threads.list()).toEqual([other])
  })

  it('tells a subscriber about threads and comments, until it stops', () => {
    const [a, b] = twoPanes()
    let calls = 0
    const stop = b.dovetail.threads.subscribe(() => calls++)
    const { thread } = discussion(a, b)
    const before = calls
    a.dovetail.threads.reply(thread.id, 'One more')
    expect(calls).toBe(before + 1)
    a.dovetail.threads.resolve(thread.id)
    expect(calls).toBe(before + 2)
    stop()
    a.dovetail.threads.reopen(thread.id)
    a.dovetail.threads.reply(thread.id, 'Not heard')
    expect(calls).toBe(before + 2)
  })

  it('refuses a comment that is not in the document', () => {
    const [a] = twoPanes()
    expect(() => a.dovetail.threads.edit('nope', 'Body')).toThrow(
      'No comment "nope" in this document.',
    )
    expect(() => a.dovetail.threads.remove('nope')).toThrow('No comment "nope" in this document.')
  })

  it('keeps the edits and the reply that two offline users write at the same time', () => {
    const engine = yjsEngine({ now: () => now })
    const a = pane(engine.create(), ANN)
    a.editor.commands.insertContent('Some text')
    a.editor.commands.setTextSelection({ from: 1, to: 5 })
    const thread = a.dovetail.threads.create('Look')
    const second = a.dovetail.threads.reply(thread.id, 'Second')
    const b = pane(engine.load(a.handle.snapshot()), BOB)

    // Apart: Ann edits the first comment. Bob edits the second comment and replies.
    a.dovetail.threads.edit(thread.comments[0]!.id, 'Look here')
    b.dovetail.threads.edit(second.id, 'Second, edited')
    b.dovetail.threads.reply(thread.id, 'From Bob')
    a.handle.applyUpdate(b.handle.encodeUpdate(a.handle.encodeStateVector()), REMOTE)
    b.handle.applyUpdate(a.handle.encodeUpdate(b.handle.encodeStateVector()), REMOTE)

    for (const peer of [a, b]) {
      expect(
        peer.dovetail.threads
          .list()[0]
          ?.comments.map(c => c.body)
          .sort(),
      ).toEqual(['From Bob', 'Look here', 'Second, edited'])
    }
  })

  it('reports an edit and each remove as an activity event of the local user', () => {
    const [a, b] = twoPanes()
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
    const [a, b] = twoPanes()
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
    const [a, b] = twoPanes()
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
    const [a, b] = twoPanes()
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
  it('reports local edits once per interval, comments and restores, but not remote edits', () => {
    const [a, b] = twoPanes()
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

describe('restores', () => {
  it('are not an edit in the activity, and destroy the document of the preview', () => {
    const [a, b] = twoPanes()
    a.editor.commands.insertContent('One')
    const { id } = a.dovetail.versions.create()
    const destroyed: boolean[] = []
    const { versions } = b.handle
    const open = versions.open.bind(versions)
    versions.open = name => {
      const version = open(name)
      const destroy = version.destroy.bind(version)
      version.destroy = () => {
        destroyed.push(true)
        destroy()
      }
      return version
    }
    a.editor.commands.setContent('<p>Two</p>')
    b.dovetail.versions.restore(id)
    expect(b.events.map(event => event.verb)).toEqual(['restored'])
    expect(destroyed).toEqual([true])
    expect(a.editor.getText()).toBe('One')
  })
})

describe('capabilities', () => {
  /** An engine with Tiptap and cursors only, on the Yjs documents. */
  function limitedEngine(): DocEngine {
    const yjs = yjsEngine()
    const engine: DocEngine = {
      name: 'yjs',
      capabilities: {
        tiptap: true,
        cursors: false,
        undo: false,
        history: false,
        commentAnchors: false,
        sheet: false,
        code: false,
      },
      create: () => Object.assign(yjs.create(), { engine }),
      load: bytes => Object.assign(yjs.load(bytes), { engine }),
    }
    return engine
  }

  it('reports the capabilities and gives clear errors or no-ops for the others', () => {
    const handle = limitedEngine().create() as YjsDocHandle
    const { editor, dovetail } = pane(handle, ANN)
    expect(dovetail.capabilities).toEqual(handle.engine.capabilities)
    editor.commands.insertContent('Text')

    expect(dovetail.undo()).toBe(false)
    expect(editor.getText()).toBe('Text')
    expect(() => dovetail.versions.create()).toThrow(CapabilityError)
    expect(() => dovetail.threads.list()).toThrow(
      'The "yjs" engine does not support "commentAnchors".',
    )
    expect(editor.extensionManager.extensions.map(e => e.name)).not.toContain('collaborationCaret')
  })

  it('refuses an engine with no Tiptap binding', () => {
    const handle = limitedEngine().create()
    Object.assign(handle.engine.capabilities, { tiptap: false })
    expect(() => createDovetail({ handle, binding: yjsBinding, user: ANN })).toThrow(
      CapabilityError,
    )
    handle.destroy()
  })

  it('refuses a binding of another engine', () => {
    const handle = yjsEngine().create()
    cleanups.push(() => handle.destroy())
    expect(() =>
      createDovetail({ handle, binding: { ...yjsBinding, engine: 'loro' }, user: ANN }),
    ).toThrow('The "loro" binding cannot edit a "yjs" document.')
  })
})

describe('entries', () => {
  it('keeps the engine-neutral entry free of the engine bindings', async () => {
    const core = await import('../src/index.ts')
    expect(Object.keys(core)).not.toContain('yjsBinding')
  })
})
