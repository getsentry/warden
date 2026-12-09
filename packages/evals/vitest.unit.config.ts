import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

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
    include: ['src/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
  },
});
