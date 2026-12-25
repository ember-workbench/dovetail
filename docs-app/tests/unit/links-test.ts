import { module, test } from 'qunit'
import { destroy } from '@ember/destroyable'
import { settled, waitUntil } from '@ember/test-helpers'
import type RouterService from '@ember/routing/router-service'
import { routablePath, routeLinks } from 'docs-app/links'

const ROOT = '/dovetail/guide/'
const HERE = 'https://ember-workbench.dev/dovetail/guide/getting-started/introduction.md'

module('Unit | routablePath', function () {
  test('a link inside the guide becomes an app-relative path', function (assert) {
    assert.strictEqual(
      routablePath('/dovetail/guide/servers/express.md', HERE, ROOT),
      '/servers/express.md',
    )
    assert.strictEqual(
      routablePath('installation.md', HERE, ROOT),
      '/getting-started/installation.md',
    )
    assert.strictEqual(
      routablePath('/dovetail/guide/getting-started/installation.md#node', HERE, ROOT),
      '/getting-started/installation.md#node',
    )
    assert.strictEqual(routablePath('/dovetail/guide', HERE, ROOT), '/')
  })

  test('the browser follows links out of the guide', function (assert) {
    assert.strictEqual(routablePath('/dovetail/', HERE, ROOT), undefined, 'the project site')
    assert.strictEqual(routablePath('/dovetail/demo/', HERE, ROOT), undefined, 'the demo')
    assert.strictEqual(routablePath('/real-enums/', HERE, ROOT), undefined)
    assert.strictEqual(
      routablePath('https://github.com/ember-workbench/dovetail', HERE, ROOT),
      undefined,
    )
  })

  test('a jump to a heading on this page is left to the browser', function (assert) {
    assert.strictEqual(routablePath('#live-examples', HERE, ROOT), undefined)
  })

  test('served from the root, every same-origin path is the guide', function (assert) {
    const here = 'http://localhost:4200/getting-started/introduction.md'
    assert.strictEqual(routablePath('/servers/express.md', here, '/'), '/servers/express.md')
    assert.strictEqual(routablePath('http://example.com/', here, '/'), undefined)
  })
})

module('Unit | routeLinks', function (hooks) {
  let owner: object
  let place: HTMLElement
  let went: string[]

  hooks.beforeEach(function () {
    owner = {}
    went = []
    place = document.createElement('div')
    document.body.append(place)
    const router = { rootURL: '/', transitionTo: (path: string) => went.push(path) }
    routeLinks(owner, router as unknown as RouterService)
  })

  hooks.afterEach(function () {
    place.remove()
    destroy(owner)
  })

  /** Clicks the first element of `html`. Gives true when the browser must not follow the link. */
  function click(html: string, init: MouseEventInit = {}): boolean {
    place.innerHTML = html
    let prevented = false
    const last = (event: Event) => {
      prevented = event.defaultPrevented
      event.preventDefault()
    }
    window.addEventListener('click', last, { once: true })
    const target = place.querySelector('b, g') ?? place.firstElementChild!
    target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init }))
    return prevented
  }

  test('a plain click on a link of the guide goes to the router', function (assert) {
    assert.true(click('<a href="/servers/a.md">A</a>'))
    assert.true(click('<a href="/servers/b.md" target="_self"><b>B</b></a>'))
    assert.deepEqual(went, ['/servers/a.md', '/servers/b.md'])
  })

  test('a link to a heading opens the page, then has the hash in the URL', async function (assert) {
    const url = window.location.href
    assert.true(click('<a href="/servers/a.md?x=1#limits">A</a>'))
    await settled()
    await waitUntil(() => window.location.hash === '#limits')
    history.replaceState(history.state, '', url)
    assert.deepEqual(went, ['/servers/a.md?x=1'])
  })

  test('the browser keeps each other click', function (assert) {
    const link = '<a href="/servers/a.md">A</a>'
    for (const key of ['metaKey', 'ctrlKey', 'shiftKey', 'altKey'])
      assert.false(click(link, { [key]: true }), key)
    assert.false(click(link, { button: 1 }), 'the middle button')
    assert.false(click('<a href="/servers/a.md" target="_blank">A</a>'), 'a new tab')
    assert.false(click('<a href="/servers/a.md" download>A</a>'), 'a download')
    assert.false(click('<a>A</a>'), 'no href')
    assert.false(click('<p>A</p>'), 'no link')
    assert.false(click('<svg><a href="/servers/a.md"><g></g></a></svg>'), 'svg')
    assert.false(click('<a href="https://example.com/">A</a>'), 'another site')
    assert.deepEqual(went, [])
  })

  test('a click that another handler took does not go to the router', function (assert) {
    place.addEventListener('click', event => event.preventDefault(), { once: true })
    assert.true(click('<a href="/servers/a.md">A</a>'))
    assert.deepEqual(went, [])
  })

  test('the clicks stop with the owner', async function (assert) {
    destroy(owner)
    await settled()
    assert.false(click('<a href="/servers/a.md">A</a>'))
    assert.deepEqual(went, [])
  })

  test('a later link, or the end of the app, stops the wait for a heading', async function (assert) {
    const url = window.location.href
    const scroll = Element.prototype.scrollIntoView
    const scrolled: string[] = []
    Element.prototype.scrollIntoView = function () {
      scrolled.push(this.id)
    }
    const heading = async (id: string) => {
      const element = document.createElement('h2')
      element.id = id
      place.replaceChildren(element)
      // An observer runs before the next task.
      await new Promise(resolve => setTimeout(resolve, 0))
    }
    const wait = async (id: string) => {
      click(`<a href="/servers/a.md#${id}">A</a>`)
      await waitUntil(() => window.location.hash === `#${id}`)
    }
    try {
      await wait('there-later')
      await heading('there-later')
      await wait('first')
      click('<a href="/servers/b.md">B</a>')
      await heading('first')
      await wait('last')
      destroy(owner)
      await settled()
      await heading('last')
    } finally {
      Element.prototype.scrollIntoView = scroll
      history.replaceState(history.state, '', url)
    }
    assert.deepEqual(scrolled, ['there-later'])
  })
})
