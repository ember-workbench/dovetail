import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { PARTS, STEPS, pythonPreflight, stepsFrom, stepsOf, stepsOfArgs } from './gate.mjs'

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

const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8')

test('the parts of CI have each step of the gate, and only build is in more than one part', () => {
  const names = STEPS.map(([name]) => name)
  const inParts = Object.values(PARTS).flat()
  assert.deepEqual([...new Set(inParts)].sort(), [...names].sort())
  assert.deepEqual(
    names.filter(name => name !== 'build' && inParts.filter(step => step === name).length !== 1),
    [],
  )
})

test('CI has one job for each part', () => {
  const matrix = /^\s+part: \[(.+)\]$/m.exec(ci)?.[1].split(', ')
  assert.deepEqual(matrix, Object.keys(PARTS))
  assert.match(ci, /^\s+- run: pnpm gate --part \$\{\{ matrix\.part \}\}$/m)
})

test('the job gate always runs, and passes only when each part passed', () => {
  const gate = ci.slice(ci.indexOf('\n  gate:\n'))
  assert.match(gate, /^ {4}name: gate$/m)
  assert.match(gate, /^ {4}needs: part$/m)
  assert.match(gate, /^ {4}if: always\(\) && github\.event\.pull_request\.draft != true$/m)
  assert.match(gate, /RESULT: \$\{\{ needs\.part\.result \}\}/)
  assert.match(gate, /run: test "\$RESULT" = success$/m)
})

test('--part gives the steps of a part in the order of the gate, and refuses an unknown part', () => {
  const names = args => stepsOfArgs(args).map(([name]) => name)
  assert.deepEqual(names(['--part', 'checks']), ['format', 'build', 'lint', 'typecheck', 'unit'])
  assert.deepEqual(names(['--from', 'conformance']), ['conformance', 'site'])
  assert.equal(stepsOfArgs([]), STEPS)
  assert.throws(() => stepsOf('nope'), /no part nope; the parts are checks/)
  assert.throws(() => stepsOf(undefined), /no part/)
  assert.throws(() => stepsOfArgs(['--from', 'lint', '--part', 'site']), /not the two/)
})

test('CI installs Python and uv before the gate', () => {
  assert.match(ci, /actions\/setup-python@/)
  assert.ok(ci.indexOf('uv==0.11.32') !== -1, 'CI installs uv 0.11.32')
  assert.ok(ci.indexOf('uv==0.11.32') < ci.indexOf('run: pnpm gate'), 'uv comes before the gate')
})

test('the site step builds what pages.yml builds, so a PR proves the docs site', () => {
  const scripts = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).scripts
  const pages = readFileSync(new URL('../.github/workflows/pages.yml', import.meta.url), 'utf8')
  assert.match(pages, /build: pnpm build:pages/)
  const site = scripts['site:gate']
  for (const command of ['pnpm guide:build', 'pnpm site:build', 'pnpm site:check']) {
    assert.ok(scripts['build:pages'].split(' && ').includes(command), `build:pages runs ${command}`)
    assert.ok(site?.includes(command), `site:gate runs ${command}`)
  }
})

test('each step is a script of the root package.json', () => {
  const scripts = JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).scripts
  for (const [, command] of STEPS) assert.ok(scripts[command.replace('pnpm ', '')], command)
})

test('CI runs the gate and no other check', () => {
  const runs = [...ci.matchAll(/^\s+(?:- )?run: (.+)$/gm)].map(match => match[1])
  assert.equal(
    runs.filter(run => run.startsWith('pnpm ')).at(-1),
    'pnpm gate --part ${{ matrix.part }}',
  )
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
