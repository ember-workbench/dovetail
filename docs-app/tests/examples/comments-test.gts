// The sample of the comments guide (features/comments.md): another user writes a comment, and
// the local user answers. The page shows the code between `#region` and `#endregion`.
import { module, test } from 'qunit'
import { setupRenderingTest } from 'docs-app/tests/helpers'
import { render } from '@ember/test-helpers'
import { ember } from '@harnessed-ts/ember'
import { Comments } from '@dovetail-ts/ember'
import { inPageServer, recordComments } from '@dovetail-ts/server/browser'
import { CommentsHarness } from '@dovetail-ts/test-support'
import { configureDovetail, setupRetries } from './setup.ts'

module('Example | comments', function (hooks) {
  setupRenderingTest(hooks)
  setupRetries(hooks)

  test('another user writes a comment, and the local user answers', async function () {
    // #region comments
    const page = inPageServer({
      authenticate: token => (token ? { id: token, name: 'Ana' } : null),
      authorize: () => true,
    })
    const board = recordComments(page.server)
    const dovetail = await configureDovetail(this.owner, page, {
      getToken: () => 'u1',
      comments: {
        url: '/dovetail/comments',
        // The requests go to the comment endpoint of the server in the page.
        fetch: (url, init) => board.fetch(new Request(new URL(url, location.href), init)),
      },
    })
    const note = { type: 'note', id: '1' }
    const live = dovetail.comments(this.owner, note)
    await render(<template><Comments @comments={{live}} /></template>)
    const comments = new CommentsHarness(ember())
    await comments.state.should.equal('empty')

    const ben = { id: 'u2', name: 'Ben' }
    const first = await board.create({ target: note, author: ben, body: 'Is this final?' })
    await comments.bodies.should.eql(['Is this final?'])

    await comments.thread(0).reply('Yes, it is.')
    await comments.thread(0).authors.should.eql(['Ben', 'Ana'])

    await board.resolve(first.id, ben)
    await comments.thread(0).state.should.equal('resolved')
    // #endregion
    board.stop()
    page.server.close()
  })
})
