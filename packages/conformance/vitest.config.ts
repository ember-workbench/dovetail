import { join } from 'node:path'
import { defineConfig } from 'vitest/config'
import root from '../../vitest.config.ts'

// `pnpm conformance`: the suite in `suite/`, with the aliases and plugins of the root config.
// The global setups start the dummy Rails app (the ActionCable run) and the Django app (the
// Channels and Socket.IO runs).
export default defineConfig({
  ...root,
  root: join(import.meta.dirname, '../..'),
  test: {
    ...root.test,
    include: ['packages/conformance/suite/**/*.test.ts'],
    globalSetup: [
      'packages/conformance/suite/rails-server.ts',
      'packages/conformance/suite/django-server.ts',
    ],
  },
})
