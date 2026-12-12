import { join } from 'node:path'
import { defineConfig } from 'vitest/config'
import root from '../../vitest.config.ts'

// `pnpm --filter @dovetail-ts/call test:e2e`: the end-to-end test in two browsers, with the
// aliases and plugins of the root config. It needs Playwright with Chromium.
export default defineConfig({
  ...root,
  root: join(import.meta.dirname, '../..'),
  test: {
    ...root.test,
    include: ['packages/call/tests/e2e/**/*.e2e.ts'],
    testTimeout: 60_000,
  },
})
