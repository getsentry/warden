import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildReviewedHunkIndex, planIncrementalReview } from '../action/incremental.js';
import { parseGitDiff } from '../action/check-history.js';
import { createLocalBaselineStore, openLocalBaselineStore } from './baseline-store.js';

const EXTERNAL_ID = 'warden-incremental:v1:0123456789abcdef0123456789abcdef';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

const AUTH = ['export function authorize(user) {', '  const token = readToken();', '  return verify(token);', '}', ''].join('\n');
const AUTH_CHECKED = AUTH.replace('  return verify', '  if (!token) return false;\n  return verify');

describe('local baseline store', () => {
  let repo: string;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'warden-baselines-'));
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'warden@example.com');
    git(repo, 'config', 'user.name', 'Warden Test');
    writeFileSync(join(repo, 'auth.ts'), AUTH);
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'base');
    git(repo, 'checkout', '-q', '-b', 'feature');
  });

  afterEach(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  /** The branch diff a local run reviews: committed and uncommitted changes against main. */
  const branchDiff = () => parseGitDiff(git(repo, 'diff', '--no-color', '--no-ext-diff', '-U3', 'main'));

  it('has no baseline in a fresh clone', async () => {
    const store = openLocalBaselineStore(repo);
    expect(await store?.baselineFor(EXTERNAL_ID, 'unused')).toEqual({ reason: 'no_matching_check' });
  });

  it('gives the same skip decisions as a baseline rebuilt from the same diff', async () => {
    writeFileSync(join(repo, 'auth.ts'), AUTH_CHECKED);
    git(repo, 'commit', '-qam', 'check token');
    const reviewed = buildReviewedHunkIndex(branchDiff());
    const store = openLocalBaselineStore(repo)!;
    store.record(EXTERNAL_ID, { sha: git(repo, 'rev-parse', 'HEAD'), reviewed, dirty: false });

    writeFileSync(join(repo, 'other.ts'), 'export const x = 1;\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'more');
    const current = branchDiff();
    const lookup = await openLocalBaselineStore(repo)!.baselineFor(EXTERNAL_ID, 'unused');

    expect(lookup.baseline).toBeDefined();
    const local = planIncrementalReview(current, lookup.baseline!.reviewed);
    const ci = planIncrementalReview(current, reviewed);
    expect(local).toEqual(ci);
    expect([...(local.skipHunks.get('auth.ts') ?? [])]).toEqual([0]);
    expect(local.skipHunks.has('other.ts')).toBe(false);
  });

  it('keeps baselines per branch, so a branch switch starts fresh', async () => {
    writeFileSync(join(repo, 'auth.ts'), AUTH_CHECKED);
    git(repo, 'commit', '-qam', 'check token');
    openLocalBaselineStore(repo)!.record(EXTERNAL_ID, {
      sha: git(repo, 'rev-parse', 'HEAD'),
      reviewed: buildReviewedHunkIndex(branchDiff()),
      dirty: false,
    });

    git(repo, 'checkout', '-q', '-b', 'other', 'main');
    expect(await openLocalBaselineStore(repo)!.baselineFor(EXTERNAL_ID, 'unused')).toEqual({
      reason: 'no_matching_check',
    });

    git(repo, 'checkout', '-q', 'feature');
    expect((await openLocalBaselineStore(repo)!.baselineFor(EXTERNAL_ID, 'unused')).baseline).toBeDefined();
  });

  it('carries uncommitted changes a run reviewed once they are committed', async () => {
    writeFileSync(join(repo, 'auth.ts'), AUTH_CHECKED);
    const dirtyDiff = branchDiff();
    openLocalBaselineStore(repo)!.record(EXTERNAL_ID, {
      sha: git(repo, 'rev-parse', 'HEAD'),
      reviewed: buildReviewedHunkIndex(dirtyDiff),
      dirty: true,
    });

    git(repo, 'commit', '-qam', 'check token');
    const lookup = await openLocalBaselineStore(repo)!.baselineFor(EXTERNAL_ID, 'unused');
    const plan = planIncrementalReview(branchDiff(), lookup.baseline!.reviewed);

    expect(plan.carriedRanges).toHaveLength(plan.hunkCount);
  });

  it('does not match another fingerprint, such as a changed skill or config', async () => {
    const store = openLocalBaselineStore(repo)!;
    store.record(EXTERNAL_ID, { sha: 'a'.repeat(40), reviewed: new Map([['k', 1]]), dirty: false });

    expect(await store.baselineFor(`${EXTERNAL_ID.slice(0, -1)}0`, 'unused')).toEqual({ reason: 'no_matching_check' });
  });

  it('records nothing on a detached HEAD or outside a repository', () => {
    git(repo, 'checkout', '-q', '--detach');
    expect(openLocalBaselineStore(repo)).toBeUndefined();

    const plain = mkdtempSync(join(tmpdir(), 'warden-no-git-'));
    try {
      expect(openLocalBaselineStore(plain)).toBeUndefined();
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it('treats an unreadable file as no baseline', async () => {
    const gitDir = join(repo, '.git');
    const store = createLocalBaselineStore({ gitDir, branch: 'feature' });
    store.record(EXTERNAL_ID, { sha: 'a'.repeat(40), reviewed: new Map([['k', 1]]), dirty: false });
    const dir = join(gitDir, 'warden', 'baselines');
    const [branchDir] = readdirSync(dir);
    const [file] = readdirSync(join(dir, branchDir!));
    writeFileSync(join(dir, branchDir!, file!), '{not json');

    expect(await store.baselineFor(EXTERNAL_ID, 'unused')).toEqual({ reason: 'diff_unreadable' });
  });

  it('keeps only the newest baselines per branch', () => {
    const gitDir = join(repo, '.git');
    const store = createLocalBaselineStore({ gitDir, branch: 'feature' });
    for (let i = 0; i < 25; i++) {
      store.record(`${EXTERNAL_ID}-${i}`, { sha: 'a'.repeat(40), reviewed: new Map(), dirty: false });
    }
    const dir = join(gitDir, 'warden', 'baselines');
    const [branchDir] = readdirSync(dir);

    expect(readdirSync(join(dir, branchDir!)).filter((f) => f.endsWith('.json'))).toHaveLength(20);
  });
});
