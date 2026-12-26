import { module, test } from 'qunit'
import { loadOnce } from 'docs-app/load-once'

module('Unit | loadOnce', function () {
  test('it loads one time, and each call gets the same promise', async function (assert) {
    let loads = 0
    const load = loadOnce(async () => ++loads)
    const first = load()
    assert.strictEqual(load(), first)
    assert.strictEqual(await first, 1)
    assert.strictEqual(await load(), 1)
  })

  test('a load that fails runs again at the next call', async function (assert) {
    let loads = 0
    const load = loadOnce(async () => {
      if (++loads === 1) throw new Error('offline')
      return loads
    })
    await assert.rejects(load(), /offline/)
    assert.strictEqual(await load(), 2)
  })
})
