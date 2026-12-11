// The sample of the audit trail guide (features/audit.md): the server records events, and the
// component shows them. The page shows the code between `#region` and `#endregion`.
import { module, test } from 'qunit'
import { setupRenderingTest } from 'docs-app/tests/helpers'
import { render } from '@ember/test-helpers'
import { ember } from '@harnessed-ts/ember'
import { AuditTrail } from '@dovetail-ts/ember'
import { auditTrail, inPageServer } from '@dovetail-ts/server/browser'
import { AuditTrailHarness } from '@dovetail-ts/test-support'
import { configureDovetail, setupRetries } from './setup.ts'

module('Example | audit', function (hooks) {
  setupRenderingTest(hooks)
  setupRetries(hooks)

  test('the trail shows each event that the server records', async function () {
    // #region audit
    const page = inPageServer()
    const trail = auditTrail(page.server)
    const dovetail = await configureDovetail(this.owner, page)
    const live = dovetail.audit(this.owner, 'audit:note:1')
    await render(
      <template><AuditTrail @events={{live.events}} @broken={{live.broken}} /></template>,
    )
    const view = new AuditTrailHarness(ember())
    await view.state.should.equal('empty')

    const note = { type: 'note', id: '1' }
    await trail.record({
      action: 'created',
      actor: { type: 'user', id: 'ana' },
      target: note,
      changes: { title: [null, 'Plan'] },
    })
    await view.titles.should.deep.equal(['ana created note 1'])

    await trail.record({
      action: 'updated',
      actor: { type: 'user', id: 'ben' },
      target: note,
      changes: { title: ['Plan', 'Plan B'], password: ['old', 'new'] },
    })
    await view.titles.should.deep.equal(['ben updated note 1', 'ana created note 1'])
    await view
      .event(0)
      .changes.should.deep.equal(['title: Plan → Plan B', 'password: [redacted] → [redacted]'])

    await live.check()
    await view.states.should.deep.equal(['ok', 'ok'])
    // #endregion
    trail.stop()
    page.server.close()
  })
})
