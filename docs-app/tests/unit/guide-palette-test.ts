import { module, test } from 'qunit'
import { entriesOf } from 'docs-app/guide-palette'

const PAGE = [
  '# The offline queue and tabs',
  '',
  'Each write goes in a **queue** in IndexedDB.',
  '',
  '```ts',
  '# a comment in code, not a heading',
  '```',
  '',
  '## The `sync` state',
  '',
  'Read the [badge](../features/connection.md) for the state.',
  '',
  '### Retries and dead letters',
].join('\n')

module('Unit | guide palette', function () {
  test('a page gives one entry, and each h2 and h3 one more', function (assert) {
    assert.deepEqual(entriesOf('features/offline-queue.md', PAGE), [
      {
        id: '/features/offline-queue.md',
        title: 'The offline queue and tabs',
        page: 'The offline queue and tabs',
        text: 'Each write goes in a queue in IndexedDB.',
      },
      {
        id: '/features/offline-queue.md#the-sync-state',
        title: 'The sync state',
        page: 'The offline queue and tabs',
        text: 'Read the badge for the state.',
      },
      {
        id: '/features/offline-queue.md#retries-and-dead-letters',
        title: 'Retries and dead letters',
        page: 'The offline queue and tabs',
        text: '',
      },
    ])
  })

  test('a heading that a page repeats gets a new anchor, as GitHub gives it', function (assert) {
    const ids = entriesOf('concepts/flags.md', '# Flags\n## Setup\n## Setup\n## Setup').map(
      entry => entry.id,
    )
    assert.deepEqual(ids, [
      '/concepts/flags.md',
      '/concepts/flags.md#setup',
      '/concepts/flags.md#setup-1',
      '/concepts/flags.md#setup-2',
    ])
  })

  test('a heading keeps the underscores of a name, as its anchor does', function (assert) {
    const [, entry] = entriesOf(
      'servers/rails.md',
      '# Rails\n## `broadcasts_dovetail`\nSet `DOVETAIL_SECRET` in _each_ __process__.',
    )
    assert.deepEqual(entry, {
      id: '/servers/rails.md#broadcasts_dovetail',
      title: 'broadcasts_dovetail',
      page: 'Rails',
      text: 'Set DOVETAIL_SECRET in each process.',
    })
  })

  test('the text before the first heading and a page with no heading give no entry', function (assert) {
    assert.deepEqual(entriesOf('a.md', 'Only text.'), [])
    const entries = entriesOf('a.md', 'Before.\n# A\nAfter.\n#### Small\n```')
    assert.deepEqual(entries, [{ id: '/a.md', title: 'A', page: 'A', text: 'After. #### Small' }])
  })
})
