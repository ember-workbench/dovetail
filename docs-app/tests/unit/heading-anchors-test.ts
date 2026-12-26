import { module, test } from 'qunit'
import { role } from '@harnessed-ts/core'
import { ember } from '@harnessed-ts/ember'
import { HeadingAnchorHarness } from '@dovetail-ts/test-support'
import { linkHeadings } from 'docs-app/heading-anchors'

function prose(): HTMLElement {
  const element = document.createElement('article')
  element.innerHTML =
    '<h1>Title</h1><h2 id="setup">Setup</h2><p>…</p><h3 id="more">More</h3><h2>No id</h2>'
  return element
}

/** The link of the heading `name`. Its accessible name comes from its aria-label. */
const anchor = (element: HTMLElement, name: string) =>
  HeadingAnchorHarness.at(ember({ root: element }), role('link', { name: `Link to “${name}”` }))

module('Unit | linkHeadings', function () {
  test('gives every h2 and h3 with an id a link to itself', async function () {
    const element = prose()
    linkHeadings(element, '')
    await anchor(element, 'Setup').href.should.equal('#setup')
    await anchor(element, 'More').href.should.equal('#more')
    const env = ember({ root: element })
    await new HeadingAnchorHarness(env, [role('heading', { level: 1 })]).should.be.absent()
    await new HeadingAnchorHarness(env).count.should.equal(2)
  })

  test("leaves an example's own headings alone", async function () {
    const element = prose()
    element.insertAdjacentHTML(
      'beforeend',
      '<figure class="example"><div><h2 id="typography">Typography</h2></div></figure>',
    )
    linkHeadings(element, '')
    await anchor(element, 'Typography').should.be.absent()
    await new HeadingAnchorHarness(ember({ root: element })).count.should.equal(2)
  })

  test('scrolls to the heading the hash names', function (assert) {
    const element = prose()
    const scrolled: string[] = []
    element.children.namedItem('more')!.scrollIntoView = () => scrolled.push('more')
    assert.true(linkHeadings(element, '#more'), 'it found the target')
    assert.deepEqual(scrolled, ['more'])
  })

  test('reads the hash as percent-encoded text, or as it is when it is not', function (assert) {
    const element = document.createElement('article')
    element.innerHTML = '<h2 id="über">Über</h2><h2 id="100%">All</h2>'
    assert.true(linkHeadings(element, '#%C3%BCber'))
    assert.true(linkHeadings(element, '#100%'))
    assert.false(linkHeadings(element, '#50%'))
  })

  test('ignores a hash that names nothing, and running twice adds one link', async function (assert) {
    const element = prose()
    assert.false(linkHeadings(element, '#nothing'), 'not there (yet)')
    linkHeadings(element, '')
    await new HeadingAnchorHarness(ember({ root: element })).count.should.equal(2)
  })
})
