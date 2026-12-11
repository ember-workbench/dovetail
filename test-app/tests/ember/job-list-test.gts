// <Dovetail::JobList> on a real server: the tracker of the server sends the jobs, and
// `dovetail.jobs()` of the service reads them.
import { module, test } from 'qunit'
import { setupRenderingTest } from 'ember-qunit'
import { render } from '@ember/test-helpers'
import { testId } from '@harnessed-ts/core'
import { ember } from '@harnessed-ts/ember'
import { pseudo } from 'msgid'
import { JobList, messages } from '@dovetail-ts/ember'
import type { JobResource } from '@dovetail-ts/protocol'
import { trackJobs } from '@dovetail-ts/server/browser'
import { JobListHarness, StringsHarness } from '@dovetail-ts/test-support'
import { cancelled, failed, queued, running, succeeded } from 'test-app/stories/ember/jobs'
import { setupRetries, world } from './world.ts'
import { translatorOf } from '../helpers/translator.ts'

const ALL = [queued, running, succeeded, failed, cancelled]

module('Ember | <Dovetail::JobList>', function (hooks) {
  setupRenderingTest(hooks)
  setupRetries(hooks)

  test('shows the jobs of a room while the server works on them', async function () {
    const w = world()
    const tracker = trackJobs(w.server, { throttleMs: 0 })
    const dovetail = await w.configure(this.owner)
    const live = dovetail.jobs(this.owner, 'exports')
    await render(
      <template>
        <JobList @jobs={{live.jobs}} @onDismissFinished={{live.dismissFinished}} />
      </template>,
    )
    const list = new JobListHarness(ember())
    await list.state.should.equal('empty')
    await list.emptyText.should.equal('No jobs Work that takes a long time shows here.')
    await list.canDismissFinished.should.equal(false)

    const job = tracker.start({ name: 'export', rooms: 'exports', total: 4 })
    await list.state.should.equal('ready')
    await list.names.should.deep.equal(['Export'])
    await list.states.should.deep.equal(['queued'])
    job.progress(1, 4, 'Row 1')
    await list.job(0).units.should.equal('1 of 4')
    await list.job(0).percent.should.equal('25%')
    await list.job(0).message.should.equal('Row 1')
    await list.canDismissFinished.should.equal(false)
    job.succeed()
    await list.states.should.deep.equal(['succeeded'])
    await list.job(0).announcement.should.equal('Export: Done')

    tracker.start({ name: 'import', rooms: 'exports' })
    await list.states.should.deep.equal(['queued', 'succeeded'])
    await list.dismissFinished()
    await list.names.should.deep.equal(['Import'])
    await list.canDismissFinished.should.equal(false)
    w.destroy()
  })

  test('shows a job that started before the page joined', async function () {
    const w = world()
    const tracker = trackJobs(w.server, { throttleMs: 0 })
    tracker.start({ name: 'export', rooms: 'exports' }).progress(0.5)
    const dovetail = await w.configure(this.owner)
    const live = dovetail.jobs(this.owner, 'exports')
    await render(<template><JobList @jobs={{live.jobs}} /></template>)
    const list = new JobListHarness(ember())
    await list.states.should.deep.equal(['running'])
    await list.job(0).percent.should.equal('50%')
    w.destroy()
  })

  test('gives the log, the cancel and the block to each job', async function () {
    const calls: string[] = []
    const cancel = (job: JobResource) => calls.push(job.id)
    const jobs = [running, queued]
    await render(
      <template>
        <JobList @jobs={{jobs}} @log={{1}} @onCancel={{cancel}} as |job|>
          <span>More of {{job.id}}</span>
        </JobList>
      </template>,
    )
    const list = new JobListHarness(ember())
    await list.job(0).log.should.deep.equal(['Row 5: the date has no year'])
    await list.job(0).more.should.equal('More of j2')
    await list.job(1).cancel()
    await list.job(1).more.should.equal('More of j1')
    if (calls.join() !== 'j1') throw new Error(`expected a cancel of j1, got ${calls.join()}`)
  })

  test('each built-in string goes through the translator', async function () {
    this.owner.register('translator:main', pseudo(), { instantiate: false })
    const none: JobResource[] = []
    const noop = () => {}
    await render(
      <template>
        <div data-test-page>
          <JobList @jobs={{ALL}} @log={{true}} @onCancel={{noop}} @onDismissFinished={{noop}} />
          <JobList @jobs={{none}} />
        </div>
      </template>,
    )
    const data = [
      'Export',
      'Import',
      'Nightly report',
      'Waits for a worker',
      'Row 5: the date has no year',
      'Read the header',
      'Opened orders.csv',
      'Row 5',
      'Row 13 has no email address',
    ]
    await StringsHarness.at(ember(), testId('page'))
      .untranslated(...data)
      .should.eql([])
  })

  test('shows the text of the translator', async function () {
    this.owner.register(
      'translator:main',
      translatorOf({
        [messages.jobRunning.id]: 'En cours',
        [messages.jobUnits.id]: '{done} sur {total}',
        [messages.jobStatus.id]: '{name} : {state}',
      }),
      { instantiate: false },
    )
    const jobs = [running]
    await render(<template><JobList @jobs={{jobs}} /></template>)
    const job = new JobListHarness(ember()).job(0)
    await job.stateLabel.should.equal('En cours')
    await job.units.should.equal('5 sur 20')
    await job.announcement.should.equal('Export : En cours')
  })
})
