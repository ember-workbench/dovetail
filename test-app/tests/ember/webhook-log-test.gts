// <Dovetail::WebhookLog>: the webhooks of the app, in each state and on a real server.
import { module, test } from 'qunit'
import { setupRenderingTest } from 'ember-qunit'
import { render } from '@ember/test-helpers'
import { tracked } from '@glimmer/tracking'
import { testId } from '@harnessed-ts/core'
import { ember } from '@harnessed-ts/ember'
import { pseudo } from 'msgid'
import { WebhookLog } from '@dovetail-ts/ember'
import { webhooks } from '@dovetail-ts/server/browser'
import { DovetailHarness, StringsHarness, WebhookLogHarness } from '@dovetail-ts/test-support'
import { ALL, WebhooksDemo, delivery } from 'test-app/stories/ember/webhooks'
import { setupRetries, world } from './world.ts'

const utcTime = (iso: string) => iso.slice(11, 16)

module('Ember | <Dovetail::WebhookLog>', function (hooks) {
  setupRenderingTest(hooks)
  setupRetries(hooks)

  test('shows an empty state with no deliveries', async function () {
    const none = ALL.slice(0, 0)
    await render(<template><WebhookLog @deliveries={{none}} /></template>)
    const log = new WebhookLogHarness(ember())
    await log.state.should.equal('empty')
    await log.emptyText.should.equal(
      'No webhooks The webhooks that the app gets and sends show here.',
    )
    await log.announcement.should.equal('')
  })

  test('shows each delivery with its direction, its state and its attempts', async function () {
    await render(<template><WebhookLog @deliveries={{ALL}} @formatTime={{utcTime}} /></template>)
    const log = new WebhookLogHarness(ember())
    await log.state.should.equal('ready')
    await log.names.should.deep.equal([
      'invoice.paid',
      'invoice.sent',
      'invoice.paid',
      'customer.updated',
      'charge.succeeded',
      'charge.refunded',
    ])
    await log.states.should.deep.equal([
      'pending',
      'retrying',
      'delivered',
      'failed',
      'delivered',
      'failed',
    ])
    await log.announcement.should.equal('invoice.paid: Pending')

    const pending = log.delivery(0)
    await pending.direction.should.equal('out')
    await pending.directionLabel.should.equal('Sent')
    await pending.peer.should.equal('crm')
    await pending.stateLabel.should.equal('Pending')
    await pending.url.should.equal('https://crm.example.com/hooks')
    await pending.attempts.should.equal(null)
    await pending.status.should.equal(null)
    await pending.error.should.equal(null)

    const retrying = log.delivery(1)
    await retrying.stateLabel.should.equal('Retrying')
    await retrying.attempts.should.equal('Attempt 2 of 6')
    await retrying.status.should.equal('HTTP 503')
    await retrying.nextAttempt.should.equal('Next attempt: 09:10')
    await retrying.error.should.equal('HTTP 503')

    await log.delivery(2).status.should.equal('HTTP 200')
    await log.delivery(3).error.should.equal('No answer in 10 seconds')
    await log.delivery(3).attempts.should.equal('Attempt 6 of 6')

    const received = log.delivery(4)
    await received.direction.should.equal('in')
    await received.directionLabel.should.equal('Received')
    await received.peer.should.equal('stripe')
    await received.url.should.equal(null)
    await received.attempts.should.equal(null)
    await log.delivery(5).error.should.equal('The order 18 is not there')
  })

  test('shows "Webhook" for a delivery with no event, and the block of the app', async function () {
    const bare = [delivery('d9', { event: null, traceparent: '00-abc-def-01' })]
    await render(
      <template>
        <WebhookLog @deliveries={{bare}} as |found|>Trace
          {{found.attributes.traceparent}}</WebhookLog>
      </template>,
    )
    const log = new WebhookLogHarness(ember())
    await log.names.should.deep.equal(['Webhook'])
    await log.delivery(0).more.should.equal('Trace 00-abc-def-01')
  })

  test('has a Retry button only with @onRetry, for a delivery that is not delivered', async function () {
    class State {
      @tracked asked = ''
    }
    const state = new State()
    const retry = (id: string) => (state.asked = id)
    await render(
      <template>
        <WebhookLog @deliveries={{ALL}} @onRetry={{retry}} />
        <output data-test-asked>{{state.asked}}</output>
      </template>,
    )
    const log = new WebhookLogHarness(ember())
    await log.delivery(0).canRetry.should.equal(false)
    await log.delivery(1).canRetry.should.equal(true)
    await log.delivery(2).canRetry.should.equal(false)
    await log.delivery(3).canRetry.should.equal(true)
    await log.delivery(4).canRetry.should.equal(false)
    await log.delivery(5).canRetry.should.equal(true)
    await log.delivery(3).retryLabel.should.equal('Retry customer.updated')
    await log.delivery(3).retry()
    await DovetailHarness.at(ember(), testId('asked')).text.should.equal('d4')
  })

  test('has no Retry button with no @onRetry', async function () {
    await render(<template><WebhookLog @deliveries={{ALL}} /></template>)
    await new WebhookLogHarness(ember()).delivery(3).canRetry.should.equal(false)
  })

  test('shows the deliveries of the service while the server sends them', async function () {
    const w = world()
    let status = 503
    const outbox = webhooks(w.server, {
      backoffMs: [60_000],
      id: () => 'd1',
      fetch: () => Promise.resolve(new Response(null, { status })),
    })
    outbox.endpoint('crm', { url: 'https://crm.example.com/hooks?key=1', secret: 'plain' })
    const dovetail = await w.configure(this.owner)
    const live = dovetail.webhooks(this.owner)
    await render(<template><WebhookLog @deliveries={{live.deliveries}} /></template>)
    const log = new WebhookLogHarness(ember())
    await log.state.should.equal('empty')
    await outbox.send('crm', { event: 'invoice.paid', payload: { id: 7 } })
    await log.states.should.deep.equal(['retrying'])
    await log.delivery(0).url.should.equal('https://crm.example.com/hooks')
    await log.delivery(0).attempts.should.equal('Attempt 1 of 2')
    await log.announcement.should.equal('invoice.paid: Retrying')
    status = 200
    await outbox.retry('d1')
    await log.states.should.deep.equal(['delivered'])
    await log.delivery(0).status.should.equal('HTTP 200')
    outbox.stop()
    w.destroy()
  })

  test('sends, gets and retries on the in-page server of the stories', async function () {
    const demo = new WebhooksDemo()
    demo.toggleReceiver()
    await render(
      <template>
        <WebhookLog @deliveries={{demo.live.deliveries}} @onRetry={{demo.live.retry}} />
        <output data-test-handled>{{#each demo.handled as |event|}}{{event}}{{/each}}</output>
      </template>,
    )
    const log = new WebhookLogHarness(ember())
    await demo.send()
    await log.states.should.deep.equal(['retrying'])
    demo.toggleReceiver()
    await log.delivery(0).retry()
    await log.states.should.deep.equal(['delivered'])
    await log.delivery(0).canRetry.should.equal(false)

    await demo.receive('evt_9')
    await demo.receive('evt_9')
    await log.names.should.deep.equal(['charge.succeeded', 'invoice.paid'])
    await log.delivery(0).direction.should.equal('in')
    // The inbox took the webhook only once.
    await DovetailHarness.at(ember(), testId('handled')).text.should.equal('charge.succeeded')
    demo.stop()
  })

  test('gives each string to the translator', async function () {
    this.owner.register('translator:main', pseudo(), { instantiate: false })
    const none = ALL.slice(0, 0)
    const noop = () => {}
    await render(
      <template>
        <div data-test-page>
          <WebhookLog @deliveries={{ALL}} @onRetry={{noop}} @formatTime={{utcTime}} />
          <WebhookLog @deliveries={{none}} />
        </div>
      </template>,
    )
    const page = StringsHarness.at(ember(), testId('page'))
    // The longest text first, because the name of an endpoint is a part of its URL.
    const data = ALL.flatMap(found => {
      const a = found.attributes
      return [a.event, a.peer, a.url, a.error].filter(text => text !== null)
    }).sort((a, b) => b.length - a.length)
    await page.untranslated(...data, '09:10').should.deep.equal([])
  })
})
