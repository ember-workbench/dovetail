// The sample of the record lock guide (features/locks.md): the user takes the lock of a note,
// and another user takes it over. The page shows the code between `#region` and `#endregion`.
import { module, test } from 'qunit'
import { setupRenderingTest } from 'docs-app/tests/helpers'
import { render } from '@ember/test-helpers'
import { ember } from '@harnessed-ts/ember'
import { RecordLock } from '@dovetail-ts/ember'
import { inPageServer, recordLocks } from '@dovetail-ts/server/browser'
import { RecordLockHarness } from '@dovetail-ts/test-support'
import { configureDovetail, setupRetries } from './setup.ts'

module('Example | locks', function (hooks) {
  setupRenderingTest(hooks)
  setupRetries(hooks)

  test('the user takes the lock of a record, and another user takes it over', async function () {
    // #region locks
    const page = inPageServer({
      authenticate: token => (token ? { id: token, name: token } : null),
      authorize: () => true,
    })
    const locks = recordLocks(page.server)
    const dovetail = await configureDovetail(this.owner, page, {
      getToken: () => 'u1',
      recordLocks: {
        url: '/dovetail/locks',
        // The requests go to the lock endpoint of the server in the page.
        fetch: (url, init) => locks.fetch(new Request(new URL(url, location.href), init)),
      },
    })
    const note = { type: 'note', id: '1' }
    const live = dovetail.recordLock(this.owner, note)
    await render(<template><RecordLock @lock={{live}} /></template>)
    const lock = new RecordLockHarness(ember())
    await lock.message.should.equal('No user edits this record.')

    await lock.edit()
    await lock.state.should.equal('mine')

    await locks.takeOver(note, { id: 'u2', name: 'Ben' })
    await lock.message.should.equal('Ben edits this record.')
    await lock.lost.should.equal('Ben took the lock from you.')
    // #endregion
    locks.stop()
    page.server.close()
  })
})
