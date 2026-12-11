// <Dovetail::JobProgress>: one job, in each state.
import { module, test } from 'qunit'
import { setupRenderingTest } from 'ember-qunit'
import { render, settled } from '@ember/test-helpers'
import { tracked } from '@glimmer/tracking'
import { testId } from '@harnessed-ts/core'
import { ember } from '@harnessed-ts/ember'
import { JobProgress } from '@dovetail-ts/ember'
import type { JobResource } from '@dovetail-ts/protocol'
import { JobProgressHarness } from '@dovetail-ts/test-support'
import {
  cancelled,
  failed,
  job,
  queued,
  running,
  succeeded,
  unknownLength,
} from 'test-app/stories/ember/jobs'

module('Ember | <Dovetail::JobProgress>', function (hooks) {
  setupRenderingTest(hooks)

  test('shows a queued job with its name, its state and its message', async function () {
    await render(<template><JobProgress @job={{queued}} /></template>)
    const view = new JobProgressHarness(ember())
    await view.state.should.equal('queued')
    await view.name.should.equal('Export')
    await view.stateLabel.should.equal('Queued')
    await view.message.should.equal('Waits for a worker')
    await view.percent.should.equal(null)
    await view.units.should.equal(null)
    await view.announcement.should.equal('Export: Queued')
  })

  test('shows the units, the percent and the step of a job in work', async function () {
    await render(<template><JobProgress @job={{running}} /></template>)
    const view = new JobProgressHarness(ember())
    await view.state.should.equal('running')
    await view.stateLabel.should.equal('Running')
    await view.units.should.equal('5 of 20')
    await view.percent.should.equal('25%')
    await view.message.should.equal('Row 5')
    await view.log.should.deep.equal([])
  })

  test('shows no percent for a job that cannot tell how far it is', async function () {
    await render(<template><JobProgress @job={{unknownLength}} /></template>)
    const view = new JobProgressHarness(ember())
    await view.name.should.equal('Virus scan')
    await view.percent.should.equal(null)
  })

  test('shows the error of a failed job, and a cancelled job', async function () {
    class State {
      @tracked job = failed
    }
    const state = new State()
    await render(<template><JobProgress @job={{state.job}} /></template>)
    const view = new JobProgressHarness(ember())
    await view.state.should.equal('failed')
    await view.stateLabel.should.equal('Failed')
    await view.error.should.equal('Row 13 has no email address')
    state.job = cancelled
    await settled()
    await view.state.should.equal('cancelled')
    await view.stateLabel.should.equal('Cancelled')
    await view.name.should.equal('Nightly report')
    await view.error.should.equal(null)
  })

  test('says a change of the state, and not each step of the progress', async function () {
    class State {
      @tracked job = job('j1', { state: 'running', progress: 0.1 })
    }
    const state = new State()
    await render(<template><JobProgress @job={{state.job}} /></template>)
    const view = new JobProgressHarness(ember())
    await view.announcement.should.equal('Export: Running')
    state.job = job('j1', { state: 'running', progress: 0.5 })
    await settled()
    await view.percent.should.equal('50%')
    await view.announcement.should.equal('Export: Running')
    state.job = job('j1', { state: 'succeeded', progress: 1 })
    await settled()
    await view.percent.should.equal('100%')
    await view.announcement.should.equal('Export: Done')
  })

  test('shows the last lines of the log on request', async function () {
    const long = job('j1', { state: 'running', log: ['1', '2', '3', '4', '5', '6', '7'] })
    await render(
      <template>
        <div data-test-default><JobProgress @job={{long}} @log={{true}} /></div>
        <div data-test-two><JobProgress @job={{long}} @log={{2}} /></div>
      </template>,
    )
    const five = new JobProgressHarness(ember(), [testId('default')])
    const two = new JobProgressHarness(ember(), [testId('two')])
    await five.log.should.deep.equal(['3', '4', '5', '6', '7'])
    await two.log.should.deep.equal(['6', '7'])
  })

  test('takes a name from the app, and a block with more content', async function () {
    const describe = (given: JobResource) => `Orders (${given.attributes.name})`
    const url = (given: JobResource) => (given.attributes.result as { url: string }).url
    await render(
      <template>
        <JobProgress @job={{succeeded}} @describe={{describe}} as |done|>
          <a href={{url done}}>Download</a>
        </JobProgress>
      </template>,
    )
    const view = new JobProgressHarness(ember())
    await view.name.should.equal('Orders (export)')
    await view.more.should.equal('Download')
    await view.announcement.should.equal('Orders (export): Done')
  })

  test('has a Cancel button for a job in work when the app can cancel', async function () {
    const calls: string[] = []
    const cancel = (given: JobResource) => calls.push(given.id)
    class State {
      @tracked job = running
    }
    const state = new State()
    await render(<template><JobProgress @job={{state.job}} @onCancel={{cancel}} /></template>)
    const view = new JobProgressHarness(ember())
    await view.canCancel.should.equal(true)
    await view.cancel()
    assertEqual(calls, ['j2'])
    state.job = succeeded
    await settled()
    await view.canCancel.should.equal(false)
  })

  test('has no Cancel button when the app gives no cancel', async function () {
    await render(<template><JobProgress @job={{running}} /></template>)
    await new JobProgressHarness(ember()).canCancel.should.equal(false)
  })
})

function assertEqual(actual: string[], expected: string[]): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw new Error(`expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}
