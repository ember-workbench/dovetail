import { module, test } from 'qunit'
import { setupApplicationTest } from 'docs-app/tests/helpers'
import { find, visit, waitUntil } from '@ember/test-helpers'
import { role } from '@harnessed-ts/core'
import { ember } from '@harnessed-ts/ember'
import { DovetailHarness } from '@dovetail-ts/test-support'

/** Kolay loads the prose of a page after the route. */
const timeout = 15000

module('Acceptance | heading links', function (hooks) {
  setupApplicationTest(hooks)

  const url = window.location.href
  const scroll = Element.prototype.scrollIntoView
  let scrolled: string[]

  hooks.beforeEach(function () {
    scrolled = []
    Element.prototype.scrollIntoView = function () {
      scrolled.push(this.id)
    }
  })

  hooks.afterEach(function () {
    Element.prototype.scrollIntoView = scroll
    history.replaceState(history.state, '', url)
  })

  test('a link to a heading of another page scrolls to the heading', async function (assert) {
    await visit('/features/calls.md')
    // A link of a page is relative to the URL of the page. The tests have no such URL.
    const link = document.createElement('a')
    link.href = '/servers/node-server.md#more-than-one-server'
    link.textContent = 'To the heading'
    find('main')!.before(link)
    await DovetailHarness.at(ember(), role('link', { name: 'To the heading' })).self.click()
    await waitUntil(() => scrolled.includes('more-than-one-server'), { timeout })
    assert.strictEqual(window.location.hash, '#more-than-one-server')
  })
})
