import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

const jsonOutputFile = process.env['VITEST_EVALS_JSON'];

// Roach runs the tests of one process one at a time, so parallelism is one
// project (one worker) per slice of the entries. `scripts/run.ts` sets the
// slice count and prepares the clones; run the suite through it.
const slices = Number(process.env['WARDEN_SECURITY_EVALS_SLICES']) || 1;

export default defineConfig({
  resolve: {
    alias: {
      '@sentry/warden': fileURLToPath(new URL('../warden/src/index.ts', import.meta.url)),
      '@sentry/warden-service-api': fileURLToPath(new URL('../warden-service-api/src/index.ts', import.meta.url)),
    },
  },
  test: {
    include: ['src/**/*.eval.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
    // Roach records model calls and replays them on later runs. See roach.json.
    globalSetup: ['@sentry/roach/vitest'],
    setupFiles: ['./src/setup.ts', '@sentry/roach/vitest/setup'],
    includeTaskLocation: true,
    maxWorkers: slices,
    projects: Array.from({ length: slices }, (_, index) => ({
      extends: true,
      test: { name: `slice-${index}`, env: { WARDEN_SECURITY_EVALS_SLICE: `${index}/${slices}` } },
    })),
    reporters: [
      ['vitest-evals/reporter', { toolDetails: false }],
      './src/summary.ts',
      ...(jsonOutputFile ? [['json']] : []),
    ],
    outputFile: {
      ...(jsonOutputFile ? { json: jsonOutputFile } : {}),
    },
  },
});
