import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

// A small Vitest run through the suite's real setup file (src/setup.ts), for
// scripts/setup-hooks.test.mjs. Its fixtures are named *.fixture.mjs so
// neither the suite's config nor the tooling config ever picks them up:
// several fail on purpose.
// Run in one non-isolated worker, as vitest.config.ts runs the suite.
const here = fileURLToPath(new URL('.', import.meta.url))

export default defineConfig({
  test: {
    root: here,
    globals: true,
    include: ['*.fixture.mjs'],
    setupFiles: [fileURLToPath(new URL('../../../src/setup.ts', import.meta.url))],
    pool: 'forks',
    maxWorkers: 1,
    isolate: false,
    reporters: ['json'],
    outputFile: process.env.FIXTURE_RESULTS,
  },
})
