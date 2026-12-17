// The global setup of `pnpm conformance`: it starts the dummy Rails app of
// ruby/dovetail-rails/conformance/server.rb on a free port, and stops it at the end.
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { join } from 'node:path'
import type { TestProject } from 'vitest/node'

declare module 'vitest' {
  export interface ProvidedContext {
    cableUrl: string
    /** The base URL of `Dovetail::Rails.app` in the dummy app: `/ws`, `/sse` and the rest. */
    railsUrl: string
  }
}

const READY_MS = 60_000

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

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const port = await freePort()
  const cwd = join(import.meta.dirname, '../../../ruby/dovetail-rails')
  const rails = spawn('bundle', ['exec', 'ruby', 'conformance/server.rb', String(port)], {
    cwd,
    stdio: ['ignore', 'inherit', 'inherit'],
  })
  const exited = new Promise<void>(resolve => rails.once('exit', () => resolve()))
  const stop = async () => {
    if (rails.exitCode === null) rails.kill('SIGTERM')
    await exited
  }
  const deadline = Date.now() + READY_MS
  for (;;) {
    if (rails.exitCode !== null) throw new Error('conformance: the Rails server stopped')
    try {
      if ((await fetch(`http://127.0.0.1:${port}/up`)).ok) break
    } catch {
      // Not ready yet.
    }
    if (Date.now() > deadline) {
      await stop()
      throw new Error(`conformance: the Rails server did not start in ${READY_MS} ms`)
    }
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  project.provide('cableUrl', `ws://127.0.0.1:${port}/cable`)
  project.provide('railsUrl', `http://127.0.0.1:${port}/dovetail`)
  return stop
}
