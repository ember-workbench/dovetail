import { module, test } from 'qunit'
import { setupApplicationTest } from 'docs-app/tests/helpers'
import { visit } from '@ember/test-helpers'
import { role } from '@harnessed-ts/core'
import { ember } from '@harnessed-ts/ember'
import { PaletteHarness } from '@scribe-ts/test-support'
import { DovetailHarness } from '@dovetail-ts/test-support'

/** Kolay loads the prose of a page after the route. */
const PAGE_TIMEOUT = 15000

module('Acceptance | guide palette', function (hooks) {
  setupApplicationTest(hooks)

  test('Mod+K opens the palette, and a hit opens its page', async function () {
    await visit('/')
    const palette = new PaletteHarness(ember())
    await palette.should.be.absent()

    await DovetailHarness.at(ember(), role('main')).self.press('ControlOrMeta+k')
    await palette.type('offline queue')
    await palette.labels.should.include('The offline queue and tabs')

    await palette.choose('The offline queue and tabs')
    await palette.should.be.absent()
    const title = DovetailHarness.at(ember(), role('heading', { level: 1 }))
    await title.self.waitFor('visible', { timeout: PAGE_TIMEOUT })
    await title.text.should.equal('The offline queue and tabs')
  })

  test('the search of the header opens the palette on a section of a page', async function () {
    await visit('/')
    await DovetailHarness.at(ember(), role('link', { name: /^Search this site/ })).self.click()
    const palette = new PaletteHarness(ember())
    await palette.type('dead letters')
    await palette.labels.should.include('The offline queue and tabs › Retries and dead letters')
  })
})
