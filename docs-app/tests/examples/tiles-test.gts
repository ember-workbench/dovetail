// The sample of the dashboard tiles guide (features/tiles.md): the server sets a tile, and the
// grid shows it. The page shows the code between `#region` and `#endregion`.
import { module, test } from 'qunit'
import { setupRenderingTest } from 'docs-app/tests/helpers'
import { render } from '@ember/test-helpers'
import { ember } from '@harnessed-ts/ember'
import { TileGrid } from '@dovetail-ts/ember'
import { tileRoom } from '@dovetail-ts/protocol'
import { inPageServer, tiles } from '@dovetail-ts/server/browser'
import { TileGridHarness } from '@dovetail-ts/test-support'
import { configureDovetail, setupRetries } from './setup.ts'

module('Example | tiles', function (hooks) {
  setupRenderingTest(hooks)
  setupRetries(hooks)

  test('the grid shows a tile while the server changes it', async function () {
    // #region tiles
    const page = inPageServer()
    const board = tiles(page.server, { throttleMs: 0 })
    const dovetail = await configureDovetail(this.owner, page)
    const live = dovetail.tiles(this.owner, tileRoom('sales'))
    await render(<template><TileGrid @tiles={{live.tiles}} /></template>)
    const grid = new TileGridHarness(ember())
    await grid.state.should.equal('empty')

    await board.set('orders', { dashboard: 'sales', label: 'Orders today', value: 7 })
    await grid.labels.should.deep.equal(['Orders today'])
    await board.increment('orders')
    await grid.tile(0).value.should.equal('8')

    await board.set('orders', { status: 'warn', previous: 4 })
    await grid.tile(0).state.should.equal('warn')
    await grid.tile(0).delta.should.equal('+4 (+100%)')
    await grid.tile(0).announcement.should.equal('Orders today: Warning')
    // #endregion
    board.stop()
    page.server.close()
  })
})
