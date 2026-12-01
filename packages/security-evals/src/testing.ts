import type { SuiteEntry } from './entries.js';

/** A minimal suite entry for tests. */
export function testEntry(id: string, overrides: Partial<SuiteEntry> = {}): SuiteEntry {
  return {
    id,
    source: id.includes('/') ? 'case' : 'corpus',
    kind: 'bug',
    repository: 'getsentry/sentry',
    ref: 'a'.repeat(40),
    targets: ['x.py'],
    summary: id,
    ...overrides,
  };
}
