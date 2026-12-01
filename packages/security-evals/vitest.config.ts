import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

const jsonOutputFile = process.env['VITEST_EVALS_JSON'];

// Run through `pnpm evals:security`, which maps CLI flags onto WARDEN_SECURITY_EVALS_* env vars.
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
    setupFiles: ['./src/setup.ts'],
    // Entries evaluated at once; each runs every selected skill.
    maxConcurrency: Number(process.env['WARDEN_SECURITY_EVALS_PARALLEL']) || 4,
    reporters: [
      ['vitest-evals/reporter', { toolDetails: false }],
      ...(jsonOutputFile ? [['json']] : []),
    ],
    outputFile: {
      ...(jsonOutputFile ? { json: jsonOutputFile } : {}),
    },
  },
});
