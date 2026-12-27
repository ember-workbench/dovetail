// The site shows the shared Ember Workbench "Works on" rack at the top of #servers: a gem for each
// host of the servers and the hosted adapters. Its source is workbench-works-on.json.
// `node scripts/workbench-works-on/works-on.mjs` writes it, and `--registries` updates the versions.
// Run with `node --test scripts/*.test.mjs`.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

test('the Works on rack is current, and each entry names a package folder of the repo', async () => {
  assert.ok(
    existsSync(new URL('../workbench-works-on.json', import.meta.url)),
    'workbench-works-on.json is missing',
  )
  const { check } = await import('./workbench-works-on/works-on.mjs')
  assert.deepEqual(check(ROOT), [])
})

test('the rack has each server and each hosted adapter of the repo', () => {
  const config = JSON.parse(
    readFileSync(new URL('../workbench-works-on.json', import.meta.url), 'utf8'),
  )
  const paths = config.shelves.flatMap(shelf => shelf.entries.map(entry => entry.path)).sort()
  assert.deepEqual(paths, [
    'packages/hocuspocus',
    'packages/liveblocks',
    'packages/neon',
    'packages/partykit',
    'packages/server',
    'packages/supabase',
    'python/dovetail-django',
    'python/dovetail-fastapi',
    'ruby/dovetail-rails',
  ])
})
