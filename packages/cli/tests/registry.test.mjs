// The registry of this repo: copy.config.json gives the components of the three Ember add-ons
// and the WebSocket, SSE, ActionCable and Socket.IO transports, and a copy of each one has every
// file that it imports.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildRegistry } from '../lib/build-registry.mjs'
import { run } from '../lib/copy.mjs'

const pkg = join(dirname(fileURLToPath(import.meta.url)), '..')
const version = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).version
const outDir = mkdtempSync(join(tmpdir(), 'dovetail-registry-'))
const manifest = buildRegistry({ configFile: join(pkg, 'copy.config.json'), outDir })

const ITEMS = {
  '@dovetail-ts/ember': [
    'avatar-stack',
    'connection-badge',
    'dead-letters',
    'editor',
    'live-cursors',
    'presence',
    'sync-status',
    'typing',
  ],
  '@dovetail-ts/notifications': ['activity-feed', 'inbox', 'inbox-button', 'toast-bridge'],
  '@dovetail-ts/inspector': ['dovetail-inspector'],
  '@dovetail-ts/transport-ws': ['transport-ws'],
  '@dovetail-ts/transport-sse': ['transport-sse'],
  '@dovetail-ts/transport-cable': ['transport-cable'],
  '@dovetail-ts/transport-socketio': ['transport-socketio'],
}

test('the registry has the components of the add-ons and four transports, and nothing more', () => {
  const expected = Object.values(ITEMS).flat().sort()
  assert.deepEqual(Object.keys(manifest.items).sort(), expected)
  for (const [name, item] of Object.entries(manifest.items)) {
    const [owner] = Object.entries(ITEMS).find(([, names]) => names.includes(name))
    assert.equal(item.package, owner, name)
  }
  assert.equal(manifest.command, 'dovetail')
  assert.equal(manifest.config, 'dovetail.json')
  assert.equal(manifest.path, 'app/dovetail')
  assert.equal(manifest.version, version)
})

test('each file of each item is in the registry', () => {
  for (const [name, item] of Object.entries(manifest.items)) {
    for (const file of item.files)
      assert.ok(existsSync(join(outDir, 'files', file)), `${name}: ${file}`)
    for (const other of item.registryDependencies)
      assert.ok(manifest.items[other], `${name}: ${other}`)
    for (const dependency of item.dependencies) {
      assert.ok(manifest.dependencies[dependency], `${name}: ${dependency}`)
    }
  }
})

test('a copy installs the packages of Dovetail at the version of this release', () => {
  assert.ok(manifest.items['connection-badge'].dependencies.includes('@dovetail-ts/core'))
  assert.ok(manifest.items['transport-ws'].dependencies.includes('@dovetail-ts/protocol'))
  for (const name of ['@dovetail-ts/core', '@dovetail-ts/protocol']) {
    assert.equal(manifest.dependencies[name], `^${version}`, name)
  }
})

test('a copy of the Socket.IO transport installs socket.io-client', () => {
  assert.deepEqual(manifest.items['transport-socketio'].files, ['transport-socketio/index.ts'])
  assert.ok(manifest.items['transport-socketio'].dependencies.includes('socket.io-client'))
  assert.ok(manifest.items['transport-socketio'].dependencies.includes('@dovetail-ts/protocol'))
})

test('the editor copy has its stylesheet', () => {
  assert.ok(manifest.items.editor.files.includes('ember/styles/editor.css'))
})

test('add connection-badge copies the badge and the files that it uses into app/dovetail', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'dovetail-app-'))
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'my-app' }))
  const installs = []
  const out = []
  const code = await run(['add', 'connection-badge'], {
    cwd,
    registryDir: outDir,
    isTTY: false,
    stdout: text => out.push(text),
    stderr: () => {},
    install: (pm, specs) => installs.push({ pm, specs }),
  })
  assert.equal(code, 0)
  const files = [
    'ember/components/dovetail/connection-badge.gts',
    'ember/services/dovetail.ts',
    'ember/status.ts',
    'ember/-private/status-dot.gts',
  ]
  for (const file of files) {
    assert.equal(
      readFileSync(join(cwd, 'app/dovetail', file), 'utf8'),
      readFileSync(join(outDir, 'files', file), 'utf8'),
      file,
    )
  }
  assert.ok(existsSync(join(cwd, 'dovetail.json')))
  assert.equal(installs[0].pm, 'npm')
  assert.ok(installs[0].specs.includes(`@dovetail-ts/core@^${version}`))
  assert.ok(installs[0].specs.some(spec => spec.startsWith('@ember-joinery/ember@')))
  // The app has no @dovetail-ts/ember, so the notes tell it where the service comes from.
  assert.match(out.join(''), /dovetail. service/)
})

test('add transport-ws copies the transport, and the app keeps the protocol from npm', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'dovetail-app-'))
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'my-app' }))
  const installs = []
  const code = await run(['add', 'transport-ws'], {
    cwd,
    registryDir: outDir,
    isTTY: false,
    stdout: () => {},
    stderr: () => {},
    install: (pm, specs) => installs.push({ pm, specs }),
  })
  assert.equal(code, 0)
  assert.deepEqual(manifest.items['transport-ws'].files, ['transport-ws/index.ts'])
  assert.ok(existsSync(join(cwd, 'app/dovetail/transport-ws/index.ts')))
  assert.deepEqual(installs[0].specs, [`@dovetail-ts/protocol@^${version}`])
})

test('add transport-cable copies the transport with the types of @rails/actioncable', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'dovetail-app-'))
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'my-app' }))
  const installs = []
  const code = await run(['add', 'transport-cable'], {
    cwd,
    registryDir: outDir,
    isTTY: false,
    stdout: () => {},
    stderr: () => {},
    install: (pm, specs) => installs.push({ pm, specs }),
  })
  assert.equal(code, 0)
  assert.deepEqual(manifest.items['transport-cable'].files.sort(), [
    'transport-cable/actioncable.d.ts',
    'transport-cable/index.ts',
  ])
  assert.ok(existsSync(join(cwd, 'app/dovetail/transport-cable/actioncable.d.ts')))
  assert.deepEqual(installs[0].specs.sort(), [
    `@dovetail-ts/protocol@^${version}`,
    '@rails/actioncable@^8.1.401',
  ])
})
