import { join } from 'node:path'
import { defineConfig } from 'vitest/config'
import root from '../../../../vitest.config.ts'

// The conformance suite against the Python servers (`sh python/check.sh` runs it). It is apart
// from `pnpm conformance`, because it needs `uv` on the machine. The global setup starts the
// server of `dovetail-sync` and the Django project of `dovetail-django`.
export default defineConfig({
  ...root,
  root: join(import.meta.dirname, '../../../..'),
  test: {
    ...root.test,
    // Not `*.test.ts`, so `pnpm conformance` does not run this file.
    include: ['packages/conformance/suite/python/*.suite.ts'],
    globalSetup: ['packages/conformance/suite/python/server.ts'],
  },
})
