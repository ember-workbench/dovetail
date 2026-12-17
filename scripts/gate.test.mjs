import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { STEPS, pythonPreflight, stepsFrom } from './gate.mjs'

test('the gate runs each check of CI, format first and the site build last', () => {
  assert.deepEqual(
    STEPS.map(([name]) => name),
    [
      'format',
      'build',
      'lint',
      'typecheck',
      'unit',
      'ember',
      'guide',
      'ruby',
      'python',
      'conformance',
      'site',
    ],
  )
})

test('the python step runs python/check.sh, after the Ruby specs and before conformance', () => {
  const scripts = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).scripts
  const python = STEPS.find(([name]) => name === 'python')
  assert.equal(python?.[1], 'pnpm test:python')
  assert.ok(scripts['test:python']?.includes('sh python/check.sh'), 'test:python runs check.sh')
})

test('the python step stops with a clear message when uv is missing', () => {
  const missing = pythonPreflight(() => false)
  assert.match(missing ?? '', /uv/)
  assert.match(missing ?? '', /pipx install uv==0\.11\.32/)
  assert.equal(
    pythonPreflight(() => true),
    undefined,
  )
})

test('CI installs Python and uv before the gate', () => {
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  assert.match(ci, /actions\/setup-python@/)
  assert.ok(ci.indexOf('uv==0.11.32') !== -1, 'CI installs uv 0.11.32')
  assert.ok(ci.indexOf('uv==0.11.32') < ci.indexOf('run: pnpm gate'), 'uv comes before the gate')
})

test('the site step builds what pages.yml builds, so a PR proves the docs site', () => {
  const scripts = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).scripts
  const pages = readFileSync(new URL('../.github/workflows/pages.yml', import.meta.url), 'utf8')
  const site = scripts['site:gate']
  for (const command of ['pnpm guide:build', 'pnpm site:build', 'pnpm site:check']) {
    assert.ok(pages.includes(`run: ${command}`), `pages.yml runs ${command}`)
    assert.ok(site?.includes(command), `site:gate runs ${command}`)
  }
})

test('each step is a script of the root package.json', () => {
  const scripts = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).scripts
  for (const [, command] of STEPS) assert.ok(scripts[command.replace('pnpm ', '')], command)
})

test('CI runs the gate and no other check', () => {
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')
  const runs = [...ci.matchAll(/^\s+(?:- )?run: (.+)$/gm)].map(match => match[1])
  assert.equal(runs.filter(run => run.startsWith('pnpm ')).at(-1), 'pnpm gate')
  assert.deepEqual(
    runs.filter(run => /^pnpm (?!install|gate)/.test(run)),
    [],
    'CI runs a pnpm check that the gate does not run',
  )
})

test('stepsFrom starts at a step, and refuses a step that does not exist', () => {
  assert.deepEqual(
    stepsFrom('ruby').map(([name]) => name),
    ['ruby', 'python', 'conformance', 'site'],
  )
  assert.throws(() => stepsFrom('nope'), /no step nope/)
})
