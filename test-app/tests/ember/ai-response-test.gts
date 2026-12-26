// <Dovetail::AiResponse>: one streamed AI response, in each state and on a real server.
import { module, test } from 'qunit'
import { setupRenderingTest } from 'ember-qunit'
import { render, settled } from '@ember/test-helpers'
import { tracked } from '@glimmer/tracking'
import { testId } from '@harnessed-ts/core'
import { ember } from '@harnessed-ts/ember'
import { pseudo } from 'msgid'
import { AiResponse, messages } from '@dovetail-ts/ember'
import type { AiResponseResource } from '@dovetail-ts/protocol'
import { aiResponses } from '@dovetail-ts/server/browser'
import { AiResponseHarness, DovetailHarness, StringsHarness } from '@dovetail-ts/test-support'
import {
  AiDemo,
  ANSWER,
  cancelled,
  done,
  failed,
  response,
  streaming,
  tooLong,
} from 'test-app/stories/ember/ai'
import { setupRetries, world } from './world.ts'
import { translatorOf } from '../helpers/translator.ts'

module('Ember | <Dovetail::AiResponse>', function (hooks) {
  setupRenderingTest(hooks)
  setupRetries(hooks)

  test('shows the text of a response in work, and that the model writes', async function () {
    await render(<template><AiResponse @response={{streaming}} /></template>)
    const view = new AiResponseHarness(ember())
    await view.state.should.equal('streaming')
    await view.label.should.equal('AI response')
    await view.content.should.equal('A dovetail joint holds two')
    await view.isStreaming.should.equal(true)
    await view.isBusy.should.equal(true)
    await view.canStop.should.equal(false)
    await view.note.should.equal(null)
    await view.announcement.should.equal('The response is in progress')
  })

  test('shows a finished response with its line breaks', async function () {
    await render(<template><AiResponse @response={{done}} @label="Answer" /></template>)
    const view = new AiResponseHarness(ember())
    await view.state.should.equal('done')
    await view.label.should.equal('Answer')
    await view.content.should.equal(ANSWER)
    await view.isStreaming.should.equal(false)
    await view.isBusy.should.equal(false)
    await view.note.should.equal(null)
    await view.error.should.equal(null)
    await view.announcement.should.equal('The response is complete')
  })

  test('shows the end of a failed, a stopped and a too long response', async function () {
    class State {
      @tracked response = failed
    }
    const state = new State()
    await render(<template><AiResponse @response={{state.response}} /></template>)
    const view = new AiResponseHarness(ember())
    await view.state.should.equal('failed')
    await view.content.should.equal('A dovetail joint')
    await view.note.should.equal('The response failed')
    await view.error.should.equal('The model is busy. Try again.')
    await view.announcement.should.equal('The response failed')
    state.response = cancelled
    await settled()
    await view.state.should.equal('cancelled')
    await view.note.should.equal('Stopped')
    await view.error.should.equal(null)
    await view.announcement.should.equal('Stopped')
    state.response = tooLong
    await settled()
    await view.state.should.equal('done')
    await view.note.should.equal('The response stopped at the maximum length')
  })

  test('shows text with markup as plain text', async function () {
    const markup = response('r9', { state: 'done', text: '<b>Bold</b> & <script>x</script>' })
    await render(<template><AiResponse @response={{markup}} /></template>)
    await new AiResponseHarness(ember()).content.should.equal('<b>Bold</b> & <script>x</script>')
  })

  test('gives the text to the block of the app', async function () {
    const upper = (text: string) => text.toUpperCase()
    await render(
      <template>
        <AiResponse @response={{cancelled}} as |text found|>
          {{upper text}}
          ({{found.attributes.state}})
        </AiResponse>
      </template>,
    )
    const view = new AiResponseHarness(ember())
    await view.content.should.include('A DOVETAIL JOINT HOLDS')
    await view.content.should.include('(cancelled)')
  })

  test('has a Stop button only for a response in work with @onCancel', async function () {
    class State {
      @tracked response = streaming
      @tracked stopped = ''
    }
    const state = new State()
    const stop = (found: AiResponseResource) => (state.stopped = found.id)
    await render(
      <template>
        <AiResponse @response={{state.response}} @onCancel={{stop}} />
        <output data-test-stopped>{{state.stopped}}</output>
      </template>,
    )
    const view = new AiResponseHarness(ember())
    await view.canStop.should.equal(true)
    await view.stop()
    await DovetailHarness.at(ember(), testId('stopped')).text.should.equal('r1')
    // The component does not change the response: the server does.
    await view.state.should.equal('streaming')
    state.response = done
    await settled()
    await view.canStop.should.equal(false)
  })

  test('shows a response of the service while the server writes it', async function () {
    const w = world()
    const ai = aiResponses(w.server, { throttleMs: 0 })
    const dovetail = await w.configure(this.owner)
    const live = dovetail.aiResponses(this.owner, 'chat:7')
    await render(
      <template>
        <div data-test-page>
          {{#each live.responses key="id" as |found|}}
            <AiResponse @response={{found}} />
          {{/each}}
        </div>
      </template>,
    )
    const handle = ai.start({ rooms: 'chat:7', model: 'm1' })
    const view = new AiResponseHarness(ember())
    await view.state.should.equal('streaming')
    await view.content.should.equal('')
    handle.append('Hel')
    handle.append('lo')
    await view.content.should.equal('Hello')
    handle.finish({ stopReason: 'end_turn' })
    await view.state.should.equal('done')
    await view.content.should.equal('Hello')
    ai.stop()
    w.destroy()
  })

  test('stops a response through the endpoint of the server', async function () {
    const demo = new AiDemo()
    const cancel = (found: AiResponseResource) => void demo.live.cancel(found.id)
    await render(
      <template>
        <div data-test-page>
          {{#each demo.live.responses key="id" as |found|}}
            <AiResponse @response={{found}} @onCancel={{cancel}} />
          {{/each}}
        </div>
      </template>,
    )
    demo.ask('Hello Ana and Ben')
    demo.step()
    demo.step()
    const view = new AiResponseHarness(ember())
    await view.content.should.equal('Hello Ana')
    await view.stop()
    await view.state.should.equal('cancelled')
    await view.note.should.equal('Stopped')
    await view.canStop.should.equal(false)
    // The model sees the signal and writes no more.
    demo.step()
    await view.content.should.equal('Hello Ana')
    demo.stop()
  })

  test('each built-in string goes through the translator', async function () {
    this.owner.register('translator:main', pseudo(), { instantiate: false })
    const noop = () => undefined
    await render(
      <template>
        <div data-test-page>
          <AiResponse @response={{streaming}} @onCancel={{noop}} />
          <AiResponse @response={{done}} />
          <AiResponse @response={{failed}} />
          <AiResponse @response={{cancelled}} />
          <AiResponse @response={{tooLong}} />
        </div>
      </template>,
    )
    await StringsHarness.at(ember(), testId('page'))
      .untranslated(
        ANSWER,
        'A dovetail joint holds two boards at',
        'A dovetail joint holds two',
        'A dovetail joint holds',
        'A dovetail joint',
        'The model is busy. Try again.',
      )
      .should.eql([])
  })

  test('shows the text of the translator', async function () {
    this.owner.register(
      'translator:main',
      translatorOf({ [messages.aiStreaming.id]: 'Rédaction…', [messages.aiStop.id]: 'Arrêter' }),
      { instantiate: false },
    )
    const noop = () => undefined
    await render(<template><AiResponse @response={{streaming}} @onCancel={{noop}} /></template>)
    const view = new AiResponseHarness(ember())
    await view.text.should.include('Rédaction…')
    await view.text.should.include('Arrêter')
  })
})
