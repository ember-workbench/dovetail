// The sample of the job status guide (features/jobs.md): the server tracks a job, and the list
// shows it. The page shows the code between `#region` and `#endregion`.
import { module, test } from 'qunit'
import { setupRenderingTest } from 'docs-app/tests/helpers'
import { render } from '@ember/test-helpers'
import { ember } from '@harnessed-ts/ember'
import { JobList } from '@dovetail-ts/ember'
import { inPageServer, trackJobs } from '@dovetail-ts/server/browser'
import { JobListHarness } from '@dovetail-ts/test-support'
import { configureDovetail, setupRetries } from './setup.ts'

module('Example | jobs', function (hooks) {
  setupRenderingTest(hooks)
  setupRetries(hooks)

  test('the list shows a job while the server works on it', async function () {
    // #region jobs
    const page = inPageServer()
    const jobs = trackJobs(page.server)
    const dovetail = await configureDovetail(this.owner, page)
    const live = dovetail.jobs(this.owner, 'exports')
    await render(<template><JobList @jobs={{live.jobs}} /></template>)
    const list = new JobListHarness(ember())
    await list.state.should.equal('empty')

    const job = jobs.start({ name: 'export', rooms: 'exports', total: 20 })
    await list.states.should.deep.equal(['queued'])
    job.progress(5, 20, 'Row 5')
    await list.job(0).percent.should.equal('25%')
    await list.job(0).message.should.equal('Row 5')

    job.succeed({ url: '/exports/1.csv' })
    await list.job(0).stateLabel.should.equal('Done')
    await list.job(0).announcement.should.equal('Export: Done')
    // #endregion
    jobs.stop()
    page.server.close()
  })
})
