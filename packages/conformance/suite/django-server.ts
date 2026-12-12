// The global setup of `pnpm conformance`: it starts the Django app of
// python/dovetail-django/conformance/ with Daphne, and stops it at the end. Each run of the cases
// gets its own app and database, because the cases use the same notification ids in each run.
// It uses the virtual environment of the `python` step of the gate (scripts/python-check.sh).
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { join } from 'node:path'
import type { TestProject } from 'vitest/node'

declare module 'vitest' {
  export interface ProvidedContext {
    djangoUrls: Record<DjangoRun, string>
  }
}

/** The runs of the cases against the Django app. */
export const DJANGO_RUNS = ['websocket', 'socketio-websocket', 'socketio-polling'] as const
export type DjangoRun = (typeof DJANGO_RUNS)[number]

const READY_MS = 120_000

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      probe.close(() => resolve(typeof address === 'object' && address ? address.port : 0))
    })
  })
}

/** Starts one app on a free port. Gives its URL and the function that stops it. */
async function start(root: string): Promise<{ url: string; stop: () => Promise<void> }> {
  const port = await freePort()
  const django = spawn(
    'uv',
    ['run', '--frozen', 'python', '-m', 'conformance.serve', String(port)],
    {
      cwd: join(root, 'python/dovetail-django'),
      env: {
        ...process.env,
        UV_PROJECT_ENVIRONMENT: join(root, 'tmp/python/dovetail-django/.venv'),
        PYTHONDONTWRITEBYTECODE: '1',
      },
      stdio: ['ignore', 'inherit', 'inherit'],
    },
  )
  const exited = new Promise<void>(resolve => django.once('exit', () => resolve()))
  const stop = async () => {
    if (django.exitCode === null) django.kill('SIGTERM')
    await exited
  }
  const deadline = Date.now() + READY_MS
  for (;;) {
    if (django.exitCode !== null) throw new Error('conformance: the Django server stopped')
    try {
      if ((await fetch(`http://127.0.0.1:${port}/up`)).ok) break
    } catch {
      // Not ready yet.
    }
    if (Date.now() > deadline) {
      await stop()
      throw new Error(`conformance: the Django server did not start in ${READY_MS} ms`)
    }
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  return { url: `http://127.0.0.1:${port}`, stop }
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const root = join(import.meta.dirname, '../../..')
  const started = await Promise.allSettled(DJANGO_RUNS.map(() => start(root)))
  const apps = started.flatMap(result => (result.status === 'fulfilled' ? [result.value] : []))
  const stopAll = async () => {
    await Promise.all(apps.map(app => app.stop()))
  }
  const failed = started.find(result => result.status === 'rejected')
  if (failed) {
    await stopAll()
    throw failed.reason
  }
  const urls = Object.fromEntries(DJANGO_RUNS.map((run, i) => [run, apps[i]!.url]))
  project.provide('djangoUrls', urls as Record<DjangoRun, string>)
  return stopAll
}
