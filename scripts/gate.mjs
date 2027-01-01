#!/usr/bin/env node
// `pnpm gate`: every check that CI runs. CI (ci.yml) runs this script and nothing else, one part
// in each job, so the local gate and CI are the same. docs/gate.md explains it.
//
//   volta run --node 24.11.1 pnpm gate      # all the steps
//   pnpm gate --from lint                   # from one step to the end
//   pnpm gate --part ember                  # the steps of one CI job
//
// Each step must pass. The script stops at the first step that fails and prints a summary.
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const STEPS = [
  ['format', 'pnpm format:check'],
  ['build', 'pnpm build'],
  ['lint', 'pnpm lint'],
  ['typecheck', 'pnpm typecheck'],
  ['unit', 'pnpm test'],
  ['ember', 'pnpm test:ember'],
  ['guide', 'pnpm test:guide'],
  ['ruby', 'pnpm test:ruby'],
  // Ruff, pytest and the conformance suite of the Python server and the Django project.
  ['python', 'pnpm test:python'],
  ['conformance', 'pnpm conformance'],
  ['site', 'pnpm site:gate'],
]

/**
 * The steps of each CI job (ci.yml). The jobs run at the same time. `build` is in each part whose
 * steps read the built packages. gate.test.mjs checks that each step is in a part, and that
 * ci.yml runs each part.
 */
export const PARTS = {
  checks: ['format', 'build', 'lint', 'typecheck', 'unit'],
  ember: ['build', 'ember'],
  guide: ['build', 'guide'],
  // The conformance run starts the Rails app, so it needs the gems.
  servers: ['ruby', 'python', 'conformance'],
  site: ['build', 'site'],
}

/** The steps of one part, in the order of the gate. */
export function stepsOf(part) {
  if (!Object.hasOwn(PARTS, part))
    throw new Error(`gate: no part ${part}; the parts are ${Object.keys(PARTS).join(', ')}`)
  return STEPS.filter(([name]) => PARTS[part].includes(name))
}

/** The steps that the arguments of the command select: `--from`, `--part`, or all of them. */
export function stepsOfArgs(args) {
  const from = args.indexOf('--from')
  const part = args.indexOf('--part')
  if (from !== -1 && part !== -1) throw new Error('gate: use --from or --part, and not the two')
  if (part !== -1) return stepsOf(args[part + 1])
  return stepsFrom(from === -1 ? undefined : args[from + 1])
}

/** The steps from the step `from` to the end. All the steps without it. */
export function stepsFrom(from) {
  if (from === undefined) return STEPS
  const index = STEPS.findIndex(([name]) => name === from)
  if (index === -1)
    throw new Error(`gate: no step ${from}; the steps are ${STEPS.map(([n]) => n).join(', ')}`)
  return STEPS.slice(index)
}

/** The version of uv that CI installs (ci.yml). */
export const UV_VERSION = '0.11.32'

/** True when the command `uv` runs. */
function uvRuns() {
  return spawnSync('uv', ['--version'], { stdio: 'ignore' }).status === 0
}

/**
 * The check before the python step: the step needs uv. A message that tells how to install uv
 * when it is missing, else undefined.
 */
export function pythonPreflight(hasUv = uvRuns) {
  if (hasUv()) return undefined
  return (
    `gate: the python step needs uv, and uv is not on the PATH. ` +
    `Install it: pipx install uv==${UV_VERSION} (or pip install uv==${UV_VERSION})`
  )
}

/** ESLint and the Ember builds need Node 24 (AGENTS.md). */
export const NODE_MAJOR = 24

function main() {
  const major = Number(process.versions.node.split('.')[0])
  if (major < NODE_MAJOR) {
    console.error(
      `gate: Node ${process.versions.node}; use Node ${NODE_MAJOR}: volta run --node 24.11.1 pnpm gate`,
    )
    process.exit(1)
  }
  const steps = stepsOfArgs(process.argv.slice(2))
  const results = []
  for (const [name, command] of steps) {
    console.log(`\n== gate: ${name} (${command})`)
    const started = Date.now()
    const refusal = name === 'python' ? pythonPreflight() : undefined
    if (refusal) console.error(refusal)
    const { status } = refusal
      ? { status: 1 }
      : spawnSync(command, { shell: true, stdio: 'inherit' })
    results.push({ name, ok: status === 0, seconds: Math.round((Date.now() - started) / 1000) })
    if (status !== 0) break
  }
  console.log('\n== gate summary')
  for (const { name, ok, seconds } of results)
    console.log(`${ok ? 'pass' : 'FAIL'}  ${name} (${seconds}s)`)
  const failed = results.some(result => !result.ok)
  if (!failed) console.log('gate: all steps pass')
  process.exit(failed ? 1 : 0)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main()
