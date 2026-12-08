import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ResolvedTrigger } from '../config/loader.js';
import type { SkillReport } from '../types/index.js';
import { getVersion } from '../utils/version.js';
import type * as VersionModule from '../utils/version.js';
import {
  baselineExternalId,
  buildReviewedHunkIndex,
  incompleteReason,
  collectCarriedRanges,
  feedbackDelivered,
  gateCoveredEverything,
  gateScopeMarker,
  hasOpenCarriedComment,
  hunkFingerprint,
  incrementalExternalId,
  isOnCarriedHunk,
  planIncrementalReview,
  readUncoveredMarker,
  uncoveredFiles,
  undeliveredFiles,
  withUncoveredMarker,
} from './incremental.js';

vi.mock('../utils/version.js', async (importOriginal) => ({
  ...(await importOriginal<typeof VersionModule>()),
  getVersion: vi.fn(() => '1.0.0'),
}));

const AUTH_PATCH = [
  '@@ -10,3 +10,4 @@ export function authorize(user) {',
  '   const token = readToken();',
  '+  if (!token) return false;',
  '   return verify(token);',
  ' }',
  '@@ -40,2 +41,3 @@ export function logout() {',
  '   clearSession();',
  '+  audit("logout");',
  ' }',
].join('\n');

/** Same hunks as AUTH_PATCH, shifted by an unrelated change merged from the base branch. */
const AUTH_PATCH_SHIFTED = AUTH_PATCH
  .replace('@@ -10,3 +10,4 @@', '@@ -25,3 +25,4 @@')
  .replace('@@ -40,2 +41,3 @@', '@@ -55,2 +56,3 @@');

function trigger(overrides: Partial<ResolvedTrigger> = {}): ResolvedTrigger {
  return {
    id: 'security-review',
    skillExecutionId: 'abc123',
    name: 'security-review',
    skill: 'security-review',
    type: 'pull_request',
    filters: {},
    model: 'openai/gpt-5.5',
    ...overrides,
  } as ResolvedTrigger;
}

const skill = { name: 'security-review', prompt: 'Find injection bugs.' };
const pr = { number: 7, baseBranch: 'main' };

function report(overrides: Partial<SkillReport> = {}): SkillReport {
  return {
    skill: 'security-review',
    summary: 'done',
    findings: [],
    incremental: { externalId: 'warden-incremental:v1:abc', carriedRanges: [], complete: true },
    ...overrides,
  };
}

describe('hunkFingerprint', () => {
  it('ignores hunk header line numbers', () => {
    const [before] = buildReviewedHunkIndex([{ filename: 'src/auth.ts', patch: AUTH_PATCH }]).keys();
    const [after] = buildReviewedHunkIndex([{ filename: 'src/auth.ts', patch: AUTH_PATCH_SHIFTED }]).keys();
    expect(after).toBe(before);
  });

  it('differs by file path', () => {
    expect(hunkFingerprint('a.ts', ['+x'])).not.toBe(hunkFingerprint('b.ts', ['+x']));
  });

  it('ignores a trailing empty line from a patch that ends in a newline', () => {
    expect(hunkFingerprint('a.ts', ['+x', ''])).toBe(hunkFingerprint('a.ts', ['+x']));
  });
});

describe('planIncrementalReview', () => {
  it('skips hunks that moved but did not change', () => {
    const reviewed = buildReviewedHunkIndex([{ filename: 'src/auth.ts', patch: AUTH_PATCH }]);
    const plan = planIncrementalReview([{ filename: 'src/auth.ts', patch: AUTH_PATCH_SHIFTED }], reviewed);

    expect([...(plan.skipHunks.get('src/auth.ts') ?? [])]).toEqual([0, 1]);
    expect(plan.carriedRanges).toEqual([
      { path: 'src/auth.ts', startLine: 25, endLine: 28 },
      { path: 'src/auth.ts', startLine: 56, endLine: 58 },
    ]);
  });

  it('reviews a hunk whose content changed since the baseline', () => {
    const reviewed = buildReviewedHunkIndex([{ filename: 'src/auth.ts', patch: AUTH_PATCH }]);
    const edited = AUTH_PATCH.replace('audit("logout")', 'audit("logout", user)');
    const plan = planIncrementalReview([{ filename: 'src/auth.ts', patch: edited }], reviewed);

    expect([...(plan.skipHunks.get('src/auth.ts') ?? [])]).toEqual([0]);
  });

  it('carries each reviewed hunk forward at most once', () => {
    const hunk = '@@ -1,1 +1,2 @@\n context\n+added';
    const reviewed = buildReviewedHunkIndex([{ filename: 'a.ts', patch: hunk }]);
    const plan = planIncrementalReview(
      [{ filename: 'a.ts', patch: `${hunk}\n${hunk.replace('-1,1 +1,2', '-9,1 +10,2')}` }],
      reviewed
    );

    expect([...(plan.skipHunks.get('a.ts') ?? [])]).toEqual([0]);
  });

  it('reviews everything when the baseline is empty', () => {
    const plan = planIncrementalReview([{ filename: 'src/auth.ts', patch: AUTH_PATCH }], new Map());
    expect(plan.skipHunks.size).toBe(0);
    expect(plan.carriedRanges).toEqual([]);
  });
});

/**
 * AUTH_PATCH after a merge from the base branch, which shifted both hunks and
 * changed a line next to the PR's first change. The PR's own lines are the same.
 */
const AUTH_PATCH_BASE_DRIFT = AUTH_PATCH_SHIFTED.replace(
  '   const token = readToken();',
  '   const token = readToken(request);'
);

describe('planIncrementalReview match rules', () => {
  const reviewed = buildReviewedHunkIndex([{ filename: 'src/auth.ts', patch: AUTH_PATCH }]);

  it('carries a hunk whose context the base branch changed under the changes rule', () => {
    const plan = planIncrementalReview([{ filename: 'src/auth.ts', patch: AUTH_PATCH_BASE_DRIFT }], reviewed, 'changes');

    expect([...(plan.skipHunks.get('src/auth.ts') ?? [])]).toEqual([0, 1]);
    expect(plan.driftCount).toBe(1);
  });

  it('reviews that hunk again under the exact rule', () => {
    const plan = planIncrementalReview([{ filename: 'src/auth.ts', patch: AUTH_PATCH_BASE_DRIFT }], reviewed, 'exact');

    expect([...(plan.skipHunks.get('src/auth.ts') ?? [])]).toEqual([1]);
    expect(plan.driftCount).toBe(0);
  });

  it('defaults to the exact rule', () => {
    const plan = planIncrementalReview([{ filename: 'src/auth.ts', patch: AUTH_PATCH_BASE_DRIFT }], reviewed);
    expect(plan.driftCount).toBe(0);
  });

  it('reviews a hunk whose own lines changed under either rule', () => {
    const edited = AUTH_PATCH_BASE_DRIFT.replace('if (!token) return false;', 'if (!token) return true;');
    for (const match of ['changes', 'exact'] as const) {
      const plan = planIncrementalReview([{ filename: 'src/auth.ts', patch: edited }], reviewed, match);
      expect([...(plan.skipHunks.get('src/auth.ts') ?? [])]).toEqual([1]);
    }
  });

  it('reviews a change that moved into another function', () => {
    const moved = AUTH_PATCH_BASE_DRIFT.replace('export function authorize(user) {', 'export function impersonate(user) {');
    const plan = planIncrementalReview([{ filename: 'src/auth.ts', patch: moved }], reviewed, 'changes');

    expect([...(plan.skipHunks.get('src/auth.ts') ?? [])]).toEqual([1]);
  });

  it('does not match a repeated change on its changes alone', () => {
    // Regression guard: the same added line in two places must not let a new copy inherit the reviewed copy.
    const once = '@@ -1,2 +1,3 @@\n a\n+  return null;\n b';
    const base = buildReviewedHunkIndex([{ filename: 'a.ts', patch: once }]);
    const twice = [
      '@@ -1,2 +1,3 @@', ' a2', '+  return null;', ' b',
      '@@ -20,2 +21,3 @@', ' c', '+  return null;', ' d',
    ].join('\n');
    const plan = planIncrementalReview([{ filename: 'a.ts', patch: twice }], base, 'changes');

    expect(plan.skipHunks.size).toBe(0);
  });

  it('reviews a hunk whose context changed on both sides', () => {
    const both = AUTH_PATCH_BASE_DRIFT.replace('   return verify(token);', '   return verify(token, request);');
    const plan = planIncrementalReview([{ filename: 'src/auth.ts', patch: both }], reviewed, 'changes');

    expect([...(plan.skipHunks.get('src/auth.ts') ?? [])]).toEqual([1]);
  });

  it('does not match the same change somewhere else in the file', () => {
    // Regression guard: a one-line change in a generated bundle matched a reviewed hunk thousands of lines away.
    const base = buildReviewedHunkIndex([{ filename: 'dist/index.js', patch: '@@ -10,3 +10,3 @@\n a\n-v1\n+v2\n b' }]);
    const elsewhere = '@@ -6010,3 +6010,3 @@\n c\n-v1\n+v2\n d';
    const plan = planIncrementalReview([{ filename: 'dist/index.js', patch: elsewhere }], base, 'changes');

    expect(plan.skipHunks.size).toBe(0);
  });

  it('prefers a whole-hunk match over a changes-only one', () => {
    const plan = planIncrementalReview([{ filename: 'src/auth.ts', patch: AUTH_PATCH_SHIFTED }], reviewed, 'changes');
    expect(plan.carriedRanges).toHaveLength(2);
    expect(plan.driftCount).toBe(0);
  });
});

describe('incrementalExternalId', () => {
  const policy = { failOn: 'high', reportOn: 'medium' };

  it('is stable for the same skill and config', () => {
    expect(incrementalExternalId(trigger(), skill, policy, pr)).toBe(
      incrementalExternalId(trigger(), skill, policy, pr)
    );
    expect(incrementalExternalId(trigger(), skill, policy, pr)).toMatch(/^warden-incremental:v1:[0-9a-f]{32}$/);
  });

  it('changes when the prompt, model, paths, or policy change', () => {
    const base = incrementalExternalId(trigger(), skill, policy, pr);
    expect(incrementalExternalId(trigger(), { ...skill, prompt: 'Find SSRF.' }, policy, pr)).not.toBe(base);
    expect(incrementalExternalId(trigger({ model: 'openai/gpt-5.6' }), skill, policy, pr)).not.toBe(base);
    expect(incrementalExternalId(trigger({ filters: { paths: ['src/**'] } }), skill, policy, pr)).not.toBe(base);
    expect(incrementalExternalId(trigger(), skill, { ...policy, reportOn: 'low' }, pr)).not.toBe(base);
    expect(incrementalExternalId(trigger({ auxiliaryModel: 'openai/gpt-5.6' }), skill, policy, pr)).not.toBe(base);
  });

  it('changes when the plugin package, version, or options change', () => {
    const plugin = { package: '@acme/warden-owners', version: '1.0.0', options: { team: 'core' } };
    const base = incrementalExternalId(trigger({ plugin }), skill, policy, pr);
    expect(base).not.toBe(incrementalExternalId(trigger(), skill, policy, pr));
    expect(incrementalExternalId(trigger({ plugin: { ...plugin, version: '1.0.1' } }), skill, policy, pr)).not.toBe(base);
    expect(incrementalExternalId(trigger({ plugin: { ...plugin, options: { team: 'web' } } }), skill, policy, pr)).not.toBe(base);
  });

  it('changes when review posting policy changes', () => {
    // Skipped hunks add no findings, so a baseline from a looser policy would never apply the stricter one.
    const base = incrementalExternalId(trigger(), skill, policy, pr);
    expect(incrementalExternalId(trigger(), skill, { ...policy, requestChanges: true }, pr)).not.toBe(base);
    expect(incrementalExternalId(trigger(), skill, { ...policy, maxFindings: 5 }, pr)).not.toBe(base);
  });

  it('differs per pull request', () => {
    // Regression: a stacked PR merged in another PR's head and matched that PR's baseline, which reviewed another diff.
    expect(incrementalExternalId(trigger(), skill, policy, { ...pr, number: 8 })).not.toBe(
      incrementalExternalId(trigger(), skill, policy, pr)
    );
  });

  it('stays the same across Warden releases', () => {
    // Regression: the version was in the fingerprint, so every release reviewed every open PR again.
    const before = incrementalExternalId(trigger(), skill, policy, pr);
    vi.mocked(getVersion).mockReturnValue('1.1.0');
    expect(incrementalExternalId(trigger(), skill, policy, pr)).toBe(before);
  });

  it('changes when a file the skill reads while reviewing changes', () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'warden-skill-'));
    try {
      mkdirSync(join(rootDir, 'references'));
      writeFileSync(join(rootDir, 'references', 'python.md'), 'Check for SQL injection.');
      writeFileSync(join(rootDir, 'SPEC.md'), 'Maintainer notes.');
      const withRoot = { ...skill, rootDir };
      const base = incrementalExternalId(trigger(), withRoot, policy, pr);
      expect(base).not.toBe(incrementalExternalId(trigger(), skill, policy, pr));

      writeFileSync(join(rootDir, 'SPEC.md'), 'Edited maintainer notes.');
      expect(incrementalExternalId(trigger(), withRoot, policy, pr)).toBe(base);

      writeFileSync(join(rootDir, 'references', 'python.md'), 'Check for SQL injection and SSRF.');
      expect(incrementalExternalId(trigger(), withRoot, policy, pr)).not.toBe(base);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('changes when the PR is retargeted to another base branch', () => {
    // Baselines are rebuilt against the current base, so an old check must not match.
    expect(incrementalExternalId(trigger(), skill, policy, { ...pr, baseBranch: 'release/1.x' })).not.toBe(
      incrementalExternalId(trigger(), skill, policy, pr)
    );
  });
});

describe('gateScopeMarker', () => {
  const policy = { failOn: 'high', reportOn: 'medium' };

  it('shares the fingerprint with the incremental id so a baseline also counts as covered', () => {
    const marker = gateScopeMarker(trigger(), skill, policy, pr);
    expect(marker).toMatch(/^warden-scope:v1:[0-9a-f]{32}$/);
    expect(marker.slice('warden-scope:v1:'.length)).toBe(
      incrementalExternalId(trigger(), skill, policy, pr).slice('warden-incremental:v1:'.length)
    );
  });
});

describe('gateCoveredEverything', () => {
  it('accepts a run whose gate skipped hunks', () => {
    // Gated-out hunks were seen by the gate; only hunks it passed must reach the model.
    expect(gateCoveredEverything(report({ hunkGate: { skippedHunks: 9, pushScoped: true } }))).toBe(true);
  });

  it('rejects a run that failed hunks or hit scan limits', () => {
    expect(gateCoveredEverything(report({ failedHunks: 1 }))).toBe(false);
    expect(
      gateCoveredEverything(report({ skippedFiles: [{ filename: 'big.ts', reason: 'limit:changed_lines' }] }))
    ).toBe(false);
  });
});

describe('incompleteReason', () => {
  it('names why a run cannot be recorded for the next push', () => {
    expect(incompleteReason(report())).toBeUndefined();
    expect(incompleteReason(report({ failedHunks: 2 }))).toEqual({
      code: 'hunks_failed',
      message: '2 hunks failed to analyze',
    });
    expect(incompleteReason(report({ skippedFiles: [{ filename: 'big.ts', reason: 'limit:changed_lines' }] })))
      .toEqual({ code: 'file_skipped', message: 'big.ts was skipped (limit:changed_lines)' });
    expect(incompleteReason(report({ hunkGate: { skippedHunks: 1, pushScoped: false } }))).toEqual({
      code: 'gate_skipped_hunks',
      message: 'the skill gate skipped 1 hunk',
    });
    expect(incompleteReason(report({ plugin: { name: 'security', droppedFindings: 0, uncoveredHunks: 3 } })))
      .toEqual({ code: 'uncovered_hunks', message: 'the reviewer left 3 hunks out of covered' });
  });
});

describe('incompleteReason baselines', () => {
  it('accepts a clean run', () => {
    expect(incompleteReason(report())).toBeUndefined();
  });

  it('rejects a run where any hunk failed', () => {
    expect(incompleteReason(report({ failedHunks: 1 }))).toBeDefined();
    expect(incompleteReason(report({ failedExtractions: 1 }))).toBeDefined();
  });

  it('rejects a run where scan limits skipped files', () => {
    expect(
      incompleteReason(report({ skippedFiles: [{ filename: 'big.ts', reason: 'limit:changed_lines' }] }))
    ).toBeDefined();
  });

  it('accepts a run where files were skipped by ignore rules', () => {
    expect(
      incompleteReason(report({ skippedFiles: [{ filename: 'pnpm-lock.yaml', reason: 'ignored:builtin' }] }))
    ).toBeUndefined();
    expect(
      incompleteReason(report({ skippedFiles: [{ filename: 'docs/a.md', reason: 'ignored:user', pattern: 'docs/**' }] }))
    ).toBeUndefined();
  });

  it('rejects a run where a skill gate skipped hunks', () => {
    // A gated-out hunk was never read, and changed PR text or manifests can make the gate pass it later.
    expect(incompleteReason(report({ hunkGate: { skippedHunks: 3, pushScoped: false } }))).toBeDefined();
    expect(incompleteReason(report({ hunkGate: { skippedHunks: 0, pushScoped: false } }))).toBeUndefined();
  });

  it('rejects a run where a file was skipped as generated', () => {
    // Generated detection reads file content, so the file can be reviewable on a later push.
    expect(
      incompleteReason(report({ skippedFiles: [{ filename: 'src/schema.ts', reason: 'ignored:generated' }] }))
    ).toBeDefined();
  });
});

describe('baselineExternalId', () => {
  it('returns the id for a complete run', () => {
    expect(baselineExternalId(report())).toBe('warden-incremental:v1:abc');
  });

  it('falls back to the gate scope marker when the run is no incremental baseline', () => {
    const gateScope = { marker: 'warden-scope:v1:abc', complete: true };
    expect(baselineExternalId(report({ incremental: undefined, gateScope }))).toBe('warden-scope:v1:abc');
    expect(
      baselineExternalId(report({ incremental: { externalId: 'x', carriedRanges: [], complete: false }, gateScope }))
    ).toBe('warden-scope:v1:abc');
    expect(baselineExternalId(report({ gateScope }))).toBe('warden-incremental:v1:abc');
    expect(
      baselineExternalId(report({ incremental: undefined, gateScope: { ...gateScope, complete: false } }))
    ).toBeUndefined();
  });

  it('withholds the id when incremental review is off or the run was incomplete', () => {
    expect(baselineExternalId(report({ incremental: undefined }))).toBeUndefined();
    expect(
      baselineExternalId(report({ incremental: { externalId: 'x', carriedRanges: [], complete: false } }))
    ).toBeUndefined();
  });
});

describe('collectCarriedRanges', () => {
  it('tags ranges with the skill that carried them', () => {
    const ranges = collectCarriedRanges([
      report({
        incremental: {
          externalId: 'x',
          carriedRanges: [{ path: 'a.ts', startLine: 1, endLine: 3 }],
          complete: true,
        },
      }),
      report({ skill: 'code-review', incremental: undefined }),
    ]);
    expect(ranges).toEqual([{ path: 'a.ts', startLine: 1, endLine: 3, skill: 'security-review' }]);
  });
});

describe('isOnCarriedHunk', () => {
  const ranges = [{ path: 'a.ts', startLine: 5, endLine: 9, skill: 'security-review' }];

  it('matches a comment inside a range carried by its skill', () => {
    expect(isOnCarriedHunk({ path: 'a.ts', line: 7, skills: ['security-review'] }, ranges)).toBe(true);
  });

  it('does not match another skill, file, or line', () => {
    expect(isOnCarriedHunk({ path: 'a.ts', line: 7, skills: ['code-review'] }, ranges)).toBe(false);
    expect(isOnCarriedHunk({ path: 'b.ts', line: 7, skills: ['security-review'] }, ranges)).toBe(false);
    expect(isOnCarriedHunk({ path: 'a.ts', line: 10, skills: ['security-review'] }, ranges)).toBe(false);
  });

  it('matches a comment with no recorded skill', () => {
    expect(isOnCarriedHunk({ path: 'a.ts', line: 5 }, ranges)).toBe(true);
  });

  it('matches a shifted comment by its current GitHub line', () => {
    // Marker keeps the line from the original post; GitHub tracks the moved hunk.
    expect(isOnCarriedHunk({ path: 'a.ts', line: 1, currentLine: 6, skills: ['security-review'] }, ranges)).toBe(true);
  });

  it('ignores a stale marker line when the current GitHub line is outside carried ranges', () => {
    // Marker line 7 now falls in an unrelated carried hunk; GitHub tracks the comment to a re-reviewed hunk.
    expect(isOnCarriedHunk({ path: 'a.ts', line: 7, currentLine: 20, skills: ['security-review'] }, ranges)).toBe(
      false
    );
  });

  it('matches an outdated comment anywhere in a file its skill carried', () => {
    // GitHub drops the current line on outdated comments, and the marker line predates the shift.
    expect(isOnCarriedHunk({ path: 'a.ts', line: 40, isOutdated: true, skills: ['security-review'] }, ranges)).toBe(
      true
    );
  });

  it('does not match an outdated comment in another file or from another skill', () => {
    expect(isOnCarriedHunk({ path: 'b.ts', line: 7, isOutdated: true, skills: ['security-review'] }, ranges)).toBe(
      false
    );
    expect(isOnCarriedHunk({ path: 'a.ts', line: 7, isOutdated: true, skills: ['code-review'] }, ranges)).toBe(false);
  });
});

describe('uncoveredFiles', () => {
  it('names the files a partial run did not review', () => {
    // Regression: one file over the line limit kept every run on a PR from being a baseline.
    expect(uncoveredFiles(report({ skippedFiles: [{ filename: 'src/big.ts', reason: 'limit:file_lines' }] })))
      .toEqual(['src/big.ts']);
    expect(uncoveredFiles(report({
      failedHunks: 1,
      failedExtractions: 1,
      hunkFailures: [
        { type: 'analysis', filename: 'src/b.ts', lineRange: '1-4', code: 'unknown', message: 'timeout' },
        { type: 'extraction', filename: 'src/a.ts', lineRange: '9-12', code: 'unknown', message: 'bad json' },
      ],
      skippedFiles: [
        { filename: 'src/schema.ts', reason: 'ignored:generated' },
        { filename: 'pnpm-lock.yaml', reason: 'ignored:builtin' },
      ],
    }))).toEqual(['src/a.ts', 'src/b.ts', 'src/schema.ts']);
    expect(uncoveredFiles(report())).toEqual([]);
  });

  it('gives up when the gap is not tied to files', () => {
    expect(uncoveredFiles(report({ error: { code: 'unknown', message: 'boom' } } as Partial<SkillReport>))).toBeUndefined();
    expect(uncoveredFiles(report({ hunkGate: { skippedHunks: 1, pushScoped: false } }))).toBeUndefined();
    expect(uncoveredFiles(report({ plugin: { name: 'security', droppedFindings: 0, uncoveredHunks: 1 } }))).toBeUndefined();
    // A failure count with no per-hunk detail cannot say which file to review again.
    expect(uncoveredFiles(report({ failedHunks: 1 }))).toBeUndefined();
  });
});

describe('undeliveredFiles', () => {
  const finding = { id: 'f', severity: 'medium' as const, title: 't', description: 'd' };
  const at = (path: string) => ({ ...finding, location: { path, startLine: 3 } });

  it('names files whose findings did not reach the PR', () => {
    expect(undeliveredFiles([
      { outcome: 'posted', finding: at('src/ok.ts') },
      { outcome: 'failed', finding: at('src/a.ts') },
      { outcome: 'skipped', finding: at('src/b.ts'), skippedReason: 'max_findings' },
    ])).toEqual(['src/a.ts', 'src/b.ts']);
  });

  it('gives up when an undelivered finding has no file', () => {
    expect(undeliveredFiles([{ outcome: 'skipped', finding, skippedReason: 'review_not_posted' }])).toBeUndefined();
  });
});

describe('uncovered marker', () => {
  it('round-trips through check output text and keeps existing text', () => {
    const text = withUncoveredMarker('Details', ['src/big.ts', 'src/a b.ts']);
    expect(text).toMatch(/^Details\n\n<!-- warden-incremental-uncovered:/);
    expect(readUncoveredMarker(text)).toEqual(new Set(['src/big.ts', 'src/a b.ts']));
    expect(readUncoveredMarker(withUncoveredMarker(text, ['src/c.ts']))).toEqual(new Set(['src/c.ts']));
  });

  it('reads no marker as nothing left out and a corrupt marker as unusable', () => {
    expect(readUncoveredMarker(null)).toEqual(new Set());
    expect(readUncoveredMarker('<!-- warden-incremental-uncovered:bm90IGpzb24= -->')).toBeUndefined();
  });

  it('refuses a marker that does not fit in a check', () => {
    const files = Array.from({ length: 3000 }, (_, i) => `src/generated/module-${i}/index.ts`);
    expect(withUncoveredMarker(null, files)).toBeUndefined();
  });
});

describe('feedbackDelivered', () => {
  const finding = { id: 'f', severity: 'medium' as const, title: 't', description: 'd' };

  it('accepts posted, deduped, and batch-consolidated findings', () => {
    expect(feedbackDelivered([])).toBe(true);
    expect(
      feedbackDelivered([
        { outcome: 'posted', finding },
        { outcome: 'deduped', finding, dedupe: { source: 'warden', matchType: 'hash' } },
        { outcome: 'skipped', finding, skippedReason: 'duplicate_in_batch' },
      ])
    ).toBe(true);
  });

  it('rejects findings that never reached the PR', () => {
    expect(feedbackDelivered([{ outcome: 'failed', finding }])).toBe(false);
    for (const skippedReason of ['max_findings', 'no_inline_location', 'pull_request_changed', 'review_not_posted'] as const) {
      expect(feedbackDelivered([{ outcome: 'skipped', finding, skippedReason }])).toBe(false);
    }
  });
});

describe('hasOpenCarriedComment', () => {
  const ranges = [{ path: 'a.ts', startLine: 5, endLine: 9, skill: 'security-review' }];
  const comment = { id: 1, path: 'a.ts', line: 7, title: 't', description: 'd', contentHash: 'h', isWarden: true };

  it('is true for an unresolved Warden comment on a carried hunk', () => {
    expect(hasOpenCarriedComment([comment], ranges)).toBe(true);
  });

  it('ignores resolved, non-Warden, and uncarried comments', () => {
    expect(hasOpenCarriedComment([{ ...comment, isResolved: true }], ranges)).toBe(false);
    expect(hasOpenCarriedComment([{ ...comment, isWarden: false }], ranges)).toBe(false);
    expect(hasOpenCarriedComment([{ ...comment, line: 20 }], ranges)).toBe(false);
  });

  it('treats unknown comments as open only when something was carried', () => {
    expect(hasOpenCarriedComment(undefined, ranges)).toBe(true);
    expect(hasOpenCarriedComment(undefined, [])).toBe(false);
  });
});
