// <Dovetail::Comments>, with a real server, its comment endpoint and `LiveComments`.
import { module, test } from 'qunit'
import { setupRenderingTest } from 'ember-qunit'
import { render } from '@ember/test-helpers'
import { role, testId } from '@harnessed-ts/core'
import { ember } from '@harnessed-ts/ember'
import { pseudo } from 'msgid'
import { Comments, messages } from '@dovetail-ts/ember'
import { CommentsHarness, DovetailHarness, StringsHarness } from '@dovetail-ts/test-support'
import { CommentDemo, PEOPLE, formatTime } from 'test-app/stories/ember/comments'
import { setupRetries } from './world.ts'
import { translatorOf } from '../helpers/translator.ts'

module('Ember | <Dovetail::Comments>', function (hooks) {
  setupRenderingTest(hooks)
  setupRetries(hooks)

  test('shows the empty state, and lets the user write the first comment', async function () {
    const demo = new CommentDemo()
    await render(<template><Comments @comments={{demo.ana}} /></template>)
    const comments = new CommentsHarness(ember())
    await comments.state.should.equal('empty')
    await comments.text.should.include('No comments yet')
    await comments.write('Looks good')
    await comments.state.should.equal('ready')
    await comments.bodies.should.eql(['Looks good'])
    const comment = comments.thread(0).comment(0)
    await comment.author.should.equal('Ana Lima')
    await comment.isMine.should.equal(true)
    await comment.at.should.equal('2026-12-11T09:01:00.000Z')
    demo.stop()
  })

  test('shows the threads of the record, with the replies and the resolved state', async function () {
    const demo = new CommentDemo()
    await demo.seed()
    await render(
      <template><Comments @comments={{demo.ana}} @formatTime={{formatTime}} /></template>,
    )
    const comments = new CommentsHarness(ember())
    await comments.threadStates.should.eql(['open', 'resolved'])
    const thread = comments.thread(0)
    await thread.bodies.should.eql([
      'Is the date of the launch final?',
      'Yes. @Ana Lima, the date is 14 January.',
    ])
    await thread.authors.should.eql(['Ana Lima', 'Ben Okafor'])
    await thread.comment(0).actions.should.eql(['edit', 'delete'])
    // The comment of another user has no button.
    await thread.comment(1).actions.should.eql([])
    await thread.comment(1).isMine.should.equal(false)
    await comments.thread(1).text.should.include('Resolved')
    await comments.text.should.include('2026-12-11 09:01')
    demo.stop()
  })

  test('shows the comment of another user at once, and lets the user reply', async function () {
    const demo = new CommentDemo()
    await render(
      <template>
        <Comments data-test-ana @comments={{demo.ana}} />
        <Comments data-test-ben @comments={{demo.ben}} />
      </template>,
    )
    const ana = CommentsHarness.at(ember(), testId('ana'))
    const ben = CommentsHarness.at(ember(), testId('ben'))
    await ben.write('Is this final?')
    await ana.bodies.should.eql(['Is this final?'])
    await ana.thread(0).reply('Yes, it is.')
    await ben.thread(0).bodies.should.eql(['Is this final?', 'Yes, it is.'])
    await ben.thread(0).authors.should.eql(['Ben Okafor', 'Ana Lima'])
    demo.stop()
  })

  test('gives the form a name, so assistive technology tells it from the other forms', async function () {
    const demo = new CommentDemo()
    await render(<template><Comments @comments={{demo.ana}} /></template>)
    const form = DovetailHarness.at(ember(), role('form', { name: 'Write a comment' }))
    await form.text.should.equal('Comment')
    demo.stop()
  })

  test('lets the author change and delete a comment', async function () {
    const demo = new CommentDemo()
    await demo.seed()
    await render(
      <template>
        <Comments data-test-ana @comments={{demo.ana}} />
        <Comments data-test-ben @comments={{demo.ben}} />
      </template>,
    )
    const ana = CommentsHarness.at(ember(), testId('ana'))
    const ben = CommentsHarness.at(ember(), testId('ben'))
    const mine = ana.thread(0).comment(0)
    await mine.state.should.equal('ok')
    await mine.edit('Is the date final?')
    await mine.body.should.equal('Is the date final?')
    await mine.state.should.equal('edited')
    await ben.thread(0).comment(0).body.should.equal('Is the date final?')
    await ben.thread(0).comment(0).text.should.include('edited')
    await mine.remove()
    await mine.state.should.equal('deleted')
    await mine.body.should.equal('This comment was deleted.')
    await mine.actions.should.eql([])
    // The reply keeps its place.
    await ben
      .thread(0)
      .bodies.should.eql(['This comment was deleted.', 'Yes. @Ana Lima, the date is 14 January.'])
    demo.stop()
  })

  test('resolves a thread and opens it again, for each user', async function () {
    const demo = new CommentDemo()
    await demo.seed()
    await render(
      <template>
        <Comments data-test-ana @comments={{demo.ana}} />
        <Comments data-test-ben @comments={{demo.ben}} />
      </template>,
    )
    const ana = CommentsHarness.at(ember(), testId('ana'))
    const ben = CommentsHarness.at(ember(), testId('ben'))
    await ana.thread(0).state.should.equal('open')
    await ana.thread(0).toggleResolved()
    await ben.threadStates.should.eql(['resolved', 'resolved'])
    await ben.thread(1).toggleResolved()
    await ana.threadStates.should.eql(['resolved', 'open'])
    demo.stop()
  })

  test('mentions the people that the body names', async function () {
    const demo = new CommentDemo()
    await render(
      <template>
        <Comments data-test-ana @comments={{demo.ana}} @people={{PEOPLE}} />
        <Comments data-test-ben @comments={{demo.ben}} @people={{PEOPLE}} />
      </template>,
    )
    const ana = CommentsHarness.at(ember(), testId('ana'))
    const ben = CommentsHarness.at(ember(), testId('ben'))
    await ana.write('See this, @Ben Okafor.')
    await ben.bodies.should.eql(['See this, @Ben Okafor.'])
    await ben.thread(0).comment(0).mentionsMe.should.equal(true)
    await ana.thread(0).comment(0).mentionsMe.should.equal(false)
    demo.stop()
  })

  test('shows "Delete" on the comment of another user for a moderator, and the error of the server', async function () {
    const demo = new CommentDemo()
    await demo.seed()
    await render(<template><Comments @comments={{demo.ana}} @canModerate={{true}} /></template>)
    const comments = new CommentsHarness(ember())
    const theirs = comments.thread(0).comment(1)
    await theirs.actions.should.eql(['delete'])
    // The server does not let this user moderate.
    await theirs.remove()
    await comments.error.should.equal(
      'The comment request failed: Only the author can change this comment',
    )
    await theirs.state.should.equal('ok')
    demo.canModerate = true
    await theirs.remove()
    await theirs.state.should.equal('deleted')
    await comments.error.should.equal(null)
    demo.stop()
  })

  test('each built-in string goes through the translator', async function () {
    this.owner.register('translator:main', pseudo(), { instantiate: false })
    const empty = new CommentDemo()
    const demo = new CommentDemo()
    await demo.seed()
    await demo.ana.edit('c1', 'Is the date final?')
    await demo.ben.remove('c3')
    demo.ana.error = 'x'
    await render(
      <template>
        <div data-test-page>
          <Comments @comments={{empty.ana}} />
          <Comments @comments={{demo.ana}} @formatTime={{formatTime}} />
        </div>
      </template>,
    )
    const comments = CommentsHarness.at(ember(), testId('page'))
    await comments.bodies.should.have.length(3)
    await StringsHarness.at(ember(), testId('page'))
      .untranslated(
        'Yes. @Ana Lima, the date is 14 January.',
        'Is the date final?',
        'Ana Lima',
        'Ben Okafor',
        '2026-12-11 09:01',
        '2026-12-11 09:02',
        '2026-12-11 09:03',
        'x',
      )
      .should.eql([])
    empty.stop()
    demo.stop()
  })

  test('shows the text of the translator', async function () {
    const demo = new CommentDemo()
    this.owner.register(
      'translator:main',
      translatorOf({
        [messages.commentsEmptyTitle.id]: 'Aucun commentaire',
        [messages.commentSubmit.id]: 'Commenter',
      }),
      { instantiate: false },
    )
    await render(<template><Comments @comments={{demo.ana}} /></template>)
    const comments = new CommentsHarness(ember())
    await comments.text.should.include('Aucun commentaire')
    await comments.text.should.include('Commenter')
    demo.stop()
  })
})
