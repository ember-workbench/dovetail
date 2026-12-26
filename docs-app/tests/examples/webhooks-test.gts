// The sample of the webhooks guide (features/webhooks.md): the app sends a webhook, the receiver
// is down, and a user asks for one more attempt. The page shows the code between `#region` and
// `#endregion`.
import { module, test } from 'qunit'
import { setupRenderingTest } from 'docs-app/tests/helpers'
import { render } from '@ember/test-helpers'
import { ember } from '@harnessed-ts/ember'
import { WebhookLog } from '@dovetail-ts/ember'
import { inPageServer, webhooks } from '@dovetail-ts/server/browser'
import { WebhookLogHarness } from '@dovetail-ts/test-support'
import { configureDovetail, setupRetries } from './setup.ts'

module('Example | webhooks', function (hooks) {
  setupRenderingTest(hooks)
  setupRetries(hooks)

  test('the app sends a webhook, and a user asks for one more attempt', async function () {
    // #region webhooks
    const page = inPageServer({
      authenticate: token => (token ? { id: token } : null),
      authorize: () => true,
    })
    // The receiver of this sample is a function. It is down at first.
    let receiver = 503
    const outbox = webhooks(page.server, {
      canManage: user => user.id === 'u1',
      fetch: () => Promise.resolve(new Response(null, { status: receiver })),
    })
    outbox.endpoint('crm', { url: 'https://crm.example.com/hooks', secret: 'whsec_c2VjcmV0' })
    const dovetail = await configureDovetail(this.owner, page, {
      getToken: () => 'u1',
      webhooks: {
        url: '/dovetail/webhooks',
        // The requests go to the webhook endpoint of the server in the page.
        fetch: (url, init) => outbox.fetch(new Request(new URL(url, location.href), init)),
      },
    })
    const live = dovetail.webhooks(this.owner)
    await render(
      <template><WebhookLog @deliveries={{live.deliveries}} @onRetry={{live.retry}} /></template>,
    )

    // The app sends a webhook. The first attempt fails, so the outbox plans one more.
    await outbox.send('crm', { event: 'invoice.paid', payload: { id: 7 } })
    const log = new WebhookLogHarness(ember())
    await log.states.should.deep.equal(['retrying'])
    await log.delivery(0).attempts.should.equal('Attempt 1 of 6')
    await log.delivery(0).error.should.equal('HTTP 503')

    // The receiver is back, and the user clicks Retry.
    receiver = 200
    await log.delivery(0).retry()
    await log.states.should.deep.equal(['delivered'])
    await log.delivery(0).status.should.equal('HTTP 200')
    // #endregion
    outbox.stop()
    page.server.close()
  })
})
