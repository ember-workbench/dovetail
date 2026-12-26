// <Dovetail::TileGrid> and <Dovetail::Tile> on a real server: the board of the server sends
// the tiles, and `dovetail.tiles()` of the service reads them.
import { module, test } from 'qunit'
import { setupRenderingTest } from 'ember-qunit'
import { render } from '@ember/test-helpers'
import { testId } from '@harnessed-ts/core'
import { ember } from '@harnessed-ts/ember'
import { pseudo } from 'msgid'
import { Tile, TileGrid, messages } from '@dovetail-ts/ember'
import { tileRoom } from '@dovetail-ts/protocol'
import type { TileResource } from '@dovetail-ts/protocol'
import { tiles } from '@dovetail-ts/server/browser'
import { StringsHarness, TileGridHarness, TileHarness } from '@dovetail-ts/test-support'
import {
  door,
  errors,
  latency,
  orders,
  revenue,
  steady,
  waiting,
} from 'test-app/stories/ember/tiles'
import { setupRetries, world } from './world.ts'
import { translatorOf } from '../helpers/translator.ts'

const ALL = [orders, revenue, latency, errors, door, waiting, steady]
const english = (value: number) => value.toLocaleString('en-US')

module('Ember | <Dovetail::TileGrid>', function (hooks) {
  setupRenderingTest(hooks)
  setupRetries(hooks)

  test('shows the tiles of a dashboard while the server changes them', async function () {
    const w = world()
    const board = tiles(w.server, { throttleMs: 0 })
    const dovetail = await w.configure(this.owner)
    const live = dovetail.tiles(this.owner, tileRoom('sales'))
    await render(
      <template><TileGrid @tiles={{live.tiles}} @format={{english}} @label="Sales" /></template>,
    )
    const grid = new TileGridHarness(ember())
    await grid.state.should.equal('empty')
    await grid.name.should.equal('Sales')
    await grid.emptyText.should.equal('No tiles The numbers of this dashboard show here.')

    await board.set('latency', {
      dashboard: 'sales',
      label: 'Latency',
      value: 420,
      unit: 'ms',
      position: 2,
    })
    await board.set('orders', { dashboard: 'sales', label: 'Orders', value: 1204, position: 1 })
    await grid.state.should.equal('ready')
    await grid.labels.should.deep.equal(['Orders', 'Latency'])
    await grid.values.should.deep.equal(['1,204', '420'])
    await grid.statuses.should.deep.equal(['none', 'none'])
    await grid.tile(1).unit.should.equal('ms')
    await grid.tile(0).hasChart.should.equal(false)

    await board.increment('orders')
    await grid.tile(0).value.should.equal('1,205')
    await grid.tile(0).hasChart.should.equal(true)
    await board.set('latency', { value: 840, status: 'warn', previous: 420 })
    await grid.statuses.should.deep.equal(['none', 'warn'])
    await grid.tile(1).statusLabel.should.equal('Warning')
    await grid.tile(1).announcement.should.equal('Latency: Warning')
    await grid.tile(1).delta.should.equal('+420 (+100%)')

    await board.remove('orders')
    await grid.labels.should.deep.equal(['Latency'])
    w.destroy()
  })

  test('shows the tiles that the server had before the page joined', async function () {
    const w = world()
    const board = tiles(w.server, { throttleMs: 0 })
    await board.set('orders', { dashboard: 'sales', label: 'Orders', value: 7 })
    const dovetail = await w.configure(this.owner)
    const live = dovetail.tiles(this.owner, tileRoom('sales'))
    await render(<template><TileGrid @tiles={{live.tiles}} /></template>)
    const grid = new TileGridHarness(ember())
    await grid.values.should.deep.equal(['7'])
    await grid.name.should.equal('Dashboard')
    w.destroy()
  })

  test('gives the format and the block to each tile', async function () {
    const money = (value: number, tile: TileResource) =>
      tile.id === 'revenue' ? `$${Math.round(value)}` : String(value)
    const some = [orders, revenue]
    await render(
      <template>
        <TileGrid @tiles={{some}} @format={{money}} as |tile|>
          <span>More of {{tile.id}}</span>
        </TileGrid>
      </template>,
    )
    const grid = new TileGridHarness(ember())
    await grid.values.should.deep.equal(['1204', '$48211'])
    await grid.tile(1).delta.should.equal('−$2790 (−5.5%)')
    await grid.tile(1).more.should.equal('More of revenue')
  })

  test('each built-in string goes through the translator', async function () {
    this.owner.register('translator:main', pseudo(), { instantiate: false })
    const none: TileResource[] = []
    await render(
      <template>
        <div data-test-page>
          <TileGrid @tiles={{ALL}} @format={{english}} />
          <TileGrid @tiles={{none}} />
        </div>
      </template>,
    )
    const data = [
      'The slowest 5% of requests',
      'Checkout latency',
      'Failed payments',
      'Warehouse door',
      'Since midnight',
      'Orders today',
      'Open tickets',
      'No value yet',
      'Revenue',
      'Refunds',
      'Open',
      'USD',
      'ms',
    ]
    await StringsHarness.at(ember(), testId('page'))
      .untranslated(...data)
      .should.eql([])
  })
})

module('Ember | <Dovetail::Tile>', function (hooks) {
  setupRenderingTest(hooks)

  test('shows a number with its change, its chart and its description', async function () {
    await render(<template><Tile @tile={{orders}} @format={{english}} /></template>)
    const tile = new TileHarness(ember())
    await tile.state.should.equal('ok')
    await tile.label.should.equal('Orders today')
    await tile.value.should.equal('1,204')
    await tile.unit.should.equal(null)
    await tile.statusLabel.should.equal(null)
    await tile.delta.should.equal('+104 (+9.5%)')
    await tile.deltaLabel.should.equal('Up 104 from the value before')
    await tile.direction.should.equal('up')
    await tile.hasChart.should.equal(true)
    await tile.description.should.equal('Since midnight')
    await tile.more.should.equal(null)
    await tile.announcement.should.equal('Orders today: OK')
  })

  test('shows a change down, a change from 0, and no change', async function () {
    const some = [revenue, errors, steady]
    await render(<template><TileGrid @tiles={{some}} @format={{english}} /></template>)
    const grid = new TileGridHarness(ember())
    await grid.tile(0).delta.should.equal('−2,789.5 (−5.5%)')
    await grid.tile(0).deltaLabel.should.equal('Down 2,789.5 from the value before')
    await grid.tile(0).direction.should.equal('down')
    await grid.tile(1).delta.should.equal('+37')
    await grid.tile(1).state.should.equal('critical')
    await grid.tile(1).statusLabel.should.equal('Critical')
    await grid.tile(2).delta.should.equal('0 (0%)')
    await grid.tile(2).deltaLabel.should.equal('No change from the value before')
    await grid.tile(2).direction.should.equal('flat')
  })

  test('shows a text, and a dash for a tile with no value', async function () {
    const some = [door, waiting]
    await render(<template><TileGrid @tiles={{some}} /></template>)
    const grid = new TileGridHarness(ember())
    await grid.values.should.deep.equal(['Open', '–'])
    await grid.tile(0).delta.should.equal(null)
    await grid.tile(0).direction.should.equal(null)
    await grid.tile(0).hasChart.should.equal(false)
    await grid.tile(0).state.should.equal('none')
    await grid.tile(0).announcement.should.equal('')
  })

  test('shows the text of the translator', async function () {
    this.owner.register(
      'translator:main',
      translatorOf({
        [messages.tileWarn.id]: 'Alerte',
        [messages.tileStatus.id]: '{label} : {status}',
        [messages.tileUp.id]: 'En hausse de {change}',
      }),
      { instantiate: false },
    )
    await render(<template><Tile @tile={{latency}} @format={{english}} /></template>)
    const tile = new TileHarness(ember())
    await tile.statusLabel.should.equal('Alerte')
    await tile.announcement.should.equal('Checkout latency : Alerte')
    await tile.deltaLabel.should.equal('En hausse de 420')
  })
})
