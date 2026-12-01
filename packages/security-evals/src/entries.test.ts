import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { filterEntries, loadCaseEntries, loadCaseFiles, loadCorpusEntries, sliceEntries, type SuiteEntry } from './entries.js';

function entry(id: string, ref: string, targets: string[]): SuiteEntry {
  return { id, source: 'corpus', kind: 'bug', repository: 'getsentry/sentry', ref, targets, summary: id };
}

describe('loadCorpusEntries', () => {
  it('loads one entry per corpus finding at its pinned sha', () => {
    const entries = loadCorpusEntries();
    expect(entries).toHaveLength(86);
    expect(new Set(entries.map((e) => e.ref)).size).toBe(6);
    expect(entries[0]).toMatchObject({ id: 'sentry-vuln-001', kind: 'bug', lines: '265-275' });
  });
});

describe('loadCaseEntries', () => {
  it('names cases by file and keeps clean cases separate', () => {
    const cases = loadCaseEntries();
    expect(cases.map((c) => c.id)).toContain('sentry-grouping-url-regex-backtracking');
    expect(cases.filter((c) => c.kind === 'clean').length).toBeGreaterThan(0);
    expect(cases.every((c) => /^[0-9a-f]{40}$/.test(c.ref) && c.targets.length > 0)).toBe(true);
  });

  it('rejects a malformed case with its path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'security-evals-cases-'));
    try {
      writeFileSync(join(dir, 'leak.json'), JSON.stringify({
        kind: 'clean', summary: 's', repository: 'getsentry/sentry', ref: 'a'.repeat(40),
        targets: ['x.py'], source: 'https://github.com/getsentry/sentry/pull/1', noClean: 'why',
      }));
      expect(() => loadCaseFiles(dir)).toThrow(/leak\.json:[\s\S]*noClean only applies to bug cases/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('filterEntries', () => {
  const entries = [entry('sentry-vuln-001', 'a', ['x.py']), entry('sentry-scim', 'b', ['y.py'])];

  it('matches exact ids and trailing-star prefixes', () => {
    expect(filterEntries(entries, ['sentry-scim*']).map((e) => e.id)).toEqual(['sentry-scim']);
    expect(filterEntries(entries, ['sentry-vuln-001']).map((e) => e.id)).toEqual(['sentry-vuln-001']);
    expect(filterEntries(entries, [])).toBe(entries);
  });

  it('fails when nothing matches', () => {
    expect(() => filterEntries(entries, ['nope'])).toThrow('No entries match nope');
  });
});

describe('sliceEntries', () => {
  it('keeps each ref in one slice, balances by size, and sorts by ref', () => {
    const entries = [
      entry('b1', 'b', ['x.py']), entry('a1', 'a', ['x.py']), entry('b2', 'b', ['y.py']),
      entry('c1', 'c', ['x.py']), entry('b3', 'b', ['z.py']),
    ];
    const slices = [0, 1].map((index) => sliceEntries(entries, index, 2).map((e) => e.id));
    expect(slices).toEqual([['b1', 'b2', 'b3'], ['a1', 'c1']]);
  });
});
