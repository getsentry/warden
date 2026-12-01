import { describe, expect, it } from 'vitest';
import { summarize } from './summary.js';

describe('summarize', () => {
  it('reports each skill’s catch rate, misses with who caught them, false positives, and errors', () => {
    const summary = summarize([
      { entry: 'a', kind: 'bug', skill: 'security-review', caught: true },
      { entry: 'b', kind: 'bug', skill: 'security-review', caught: false },
      { entry: 'b-fixed', kind: 'clean', skill: 'security-review', caught: true },
      { entry: 'a', kind: 'bug', skill: 'wrdn-authz', caught: false },
      { entry: 'b', kind: 'bug', skill: 'wrdn-authz', caught: true },
    ], [{ entry: 'c', skill: 'wrdn-authz' }]);
    expect(summary).toContain('**security-review**: caught 1/2 bugs (50%), flagged 1/1 fixed');
    expect(summary).toContain('- missed: b (caught by wrdn-authz)');
    expect(summary).toContain('- flagged fixed code: b-fixed');
    expect(summary).toContain('**wrdn-authz**: caught 1/2 bugs (50%), flagged 0/0 fixed, 1 errors');
    expect(summary).toContain('- missed: a (caught by security-review)');
  });
});
