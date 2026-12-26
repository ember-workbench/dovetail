// The sample of the AI guide (features/ai.md): the server writes a response, the page shows it,
// and the user stops it. The page shows the code between `#region` and `#endregion`.
import { module, test } from 'qunit'
import { setupRenderingTest } from 'docs-app/tests/helpers'
import { render } from '@ember/test-helpers'
import { fn } from '@ember/helper'
import { ember } from '@harnessed-ts/ember'
import { AiResponse } from '@dovetail-ts/ember'
import { aiResponses, inPageServer } from '@dovetail-ts/server/browser'
import { AiResponseHarness } from '@dovetail-ts/test-support'
import { configureDovetail, setupRetries } from './setup.ts'

module('Example | ai', function (hooks) {
  setupRenderingTest(hooks)
  setupRetries(hooks)

  test('the server writes a response, and the user stops it', async function () {
    // #region ai
    const page = inPageServer({
      authenticate: token => (token ? { id: token } : null),
      authorize: () => true,
    })
    const ai = aiResponses(page.server, { throttleMs: 0 })
    const dovetail = await configureDovetail(this.owner, page, {
      getToken: () => 'u1',
      ai: {
        url: '/dovetail/ai',
        // The requests go to the AI endpoint of the server in the page.
        fetch: (url, init) => ai.fetch(new Request(new URL(url, location.href), init)),
      },
    })
    const live = dovetail.aiResponses(this.owner, 'chat:7')
    await render(
      <template>
        {{#each live.responses key='id' as |response|}}
          <AiResponse @response={{response}} @onCancel={{fn live.cancel response.id}} />
        {{/each}}
      </template>,
    )

    // The server starts a response for the user u1, and the model writes.
    const response = ai.start({ rooms: 'chat:7', model: 'my-model', requester: { id: 'u1' } })
    response.append('A dovetail joint')
    response.append(' holds two boards')
    const view = new AiResponseHarness(ember())
    await view.state.should.equal('streaming')
    await view.content.should.equal('A dovetail joint holds two boards')

    // The user clicks Stop. The server stops the response, and `response.signal` aborts, so
    // the code that reads the model stops too.
    await view.stop()
    await view.state.should.equal('cancelled')
    await view.note.should.equal('Stopped')
    // #endregion
    ai.stop()
    page.server.close()
  })
})
