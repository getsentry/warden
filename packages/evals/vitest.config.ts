import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

const jsonOutputFile = process.env['VITEST_EVALS_JSON'];

// `pnpm evals:security` and `pnpm evals:code-review` each run one corpus,
// named by WARDEN_EVALS_CORPUS; `pnpm evals` runs none.
const corpus = process.env['WARDEN_EVALS_CORPUS'];
const CORPUS_EVALS = 'src/*-corpus.eval.ts';

export default defineConfig({
  resolve: {
    alias: {
      '@sentry/warden': fileURLToPath(new URL('../warden/src/index.ts', import.meta.url)),
      // Resolve from source like @sentry/warden so evals run without a prior build.
      '@sentry/warden-service-api': fileURLToPath(new URL('../warden-service-api/src/index.ts', import.meta.url)),
      '@sentry/warden-plugin-api': fileURLToPath(new URL('../warden-plugin-api/src/index.ts', import.meta.url)),
      '@sentry/warden-plugin-code-review': fileURLToPath(new URL('../warden-plugin-code-review/src/index.ts', import.meta.url)),
      '@sentry/warden-plugin-security-review': fileURLToPath(new URL('../warden-plugin-security-review/src/index.ts', import.meta.url)),
      '@sentry/warden-plugin-security-review-orchestrated': fileURLToPath(new URL('../warden-plugin-security-review-orchestrated/src/index.ts', import.meta.url)),
    },
  },
  test: {
    // Only run eval suites.
    include: corpus ? [`src/${corpus}.eval.ts`] : ['src/**/*.eval.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', ...(corpus ? [] : [CORPUS_EVALS])],
    // Roach records model calls and replays them on later runs. See roach.json.
    globalSetup: ['@sentry/roach/vitest'],
    // Load .env, .env.local, .env.test for API keys
    setupFiles: ['./src/setup.ts', '@sentry/roach/vitest/setup'],
    includeTaskLocation: true,
    reporters: [
      ['vitest-evals/reporter', { toolDetails: false }],
      ...(jsonOutputFile ? [['json']] : []),
    ],
    outputFile: {
      ...(jsonOutputFile ? { json: jsonOutputFile } : {}),
    },
  },
});
