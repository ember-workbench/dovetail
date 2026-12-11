// The sample of the support chat guide (features/support.md): a customer writes, and an agent
// answers. The page shows the code between `#region` and `#endregion`.
import { module, test } from 'qunit'
import { setupRenderingTest } from 'docs-app/tests/helpers'
import { render } from '@ember/test-helpers'
import { ember } from '@harnessed-ts/ember'
import { SupportChat } from '@dovetail-ts/ember'
import { inPageServer, supportChat } from '@dovetail-ts/server/browser'
import { SupportChatHarness } from '@dovetail-ts/test-support'
import { configureDovetail, setupRetries } from './setup.ts'

module('Example | support', function (hooks) {
  setupRenderingTest(hooks)
  setupRetries(hooks)

  test('a customer writes, and an agent answers', async function () {
    // #region support
    const people = { u1: { id: 'u1', name: 'Ana' }, a1: { id: 'a1', name: 'Sam' } }
    const page = inPageServer({
      authenticate: token => (token === 'u1' || token === 'a1' ? people[token] : null),
      authorize: () => true,
    })
    const desk = supportChat(page.server, { isAgent: user => user.id === 'a1' })
    const dovetail = await configureDovetail(this.owner, page, {
      getToken: () => 'u1',
      support: {
        url: '/dovetail/support',
        // The requests go to the support endpoint of the server in the page.
        fetch: (url, init) => desk.fetch(new Request(new URL(url, location.href), init)),
      },
    })
    const live = dovetail.support(this.owner)
    await render(<template><SupportChat @chat={{live}} /></template>)
    const chat = new SupportChatHarness(ember())
    await chat.state.should.equal('empty')

    const ana = people.u1
    const { conversation } = await desk.start({ customer: ana, body: 'My export is empty.' })
    await chat.messages.should.eql(['My export is empty.'])
    await chat.assignee.should.equal('No agent yet')

    const sam = people.a1
    await desk.send({ conversationId: conversation.id, author: sam, body: 'Which dates?' })
    await chat.assignee.should.equal('With Sam')
    await chat.write('From 1 December to 10 December.')
    await chat.roles.should.eql(['customer', 'agent', 'customer'])

    await desk.close(conversation.id, sam)
    await chat.state.should.equal('closed')
    // #endregion
    desk.stop()
    page.server.close()
  })
})
