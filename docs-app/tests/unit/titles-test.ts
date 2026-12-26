import { module, test } from 'qunit'
import { title } from 'docs-app/titles'

module('Unit | title', function () {
  test('names read in title case', function (assert) {
    assert.strictEqual(title('getting-started'), 'Getting Started')
    assert.strictEqual(title('store-feed.md'), 'Store Feed')
    assert.strictEqual(title('auth-hooks.md'), 'Auth Hooks')
  })

  test('some names keep their own spelling', function (assert) {
    assert.strictEqual(title('crdt-engines.md'), 'CRDT Engines')
    assert.strictEqual(title('co-edit.md'), 'Co-Edit')
    assert.strictEqual(title('node-server.md'), 'Node Server')
  })

  test('a name that each object has is a name like the others', function (assert) {
    assert.strictEqual(title('constructor.md'), 'Constructor')
    assert.strictEqual(title('the-constructor.md'), 'The Constructor')
  })

  test('the Benchdog names are gone', function (assert) {
    assert.strictEqual(title('next.md'), 'Next')
    assert.strictEqual(title('openfeature'), 'Openfeature')
  })

  test("a section's index page is its overview", function (assert) {
    assert.strictEqual(title('index.md'), 'Overview')
  })
})
