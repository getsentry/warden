import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { config as dotenvConfig } from 'dotenv';
import { afterAll } from 'vitest';
import { flushSentry, initSentry } from '../../warden/src/sentry.js';
import { bridgeWardenProviderApiKeyEnv } from '../../warden/src/utils/index.js';

/**
 * Load environment variables for evals.
 * Loads in order (later files override earlier):
 * 1. .env (base config)
 * 2. .env.local (local overrides)
 * 3. .env.test (test-specific overrides)
 */
function loadTestEnv(): void {
  const root = join(import.meta.dirname, '..', '..', '..');

  const envFiles = ['.env', '.env.local', '.env.test'];

  for (const file of envFiles) {
    const path = join(root, file);
    if (existsSync(path)) {
      dotenvConfig({ path, override: true });
    }
  }
}

loadTestEnv();
bridgeWardenProviderApiKeyEnv();

// WARDEN_SENTRY_DSN sends each case's agent trace to Sentry. See harness.ts.
initSentry('evals');
afterAll(() => flushSentry());
