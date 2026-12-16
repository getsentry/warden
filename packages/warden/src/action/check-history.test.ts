import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createGitRunner,
  createIncrementalBaselineSource,
  parseGitDiff,
  readEventBeforeSha,
  type CheckHistoryOptions,
  type GitRunner,
} from './check-history.js';
import { buildReviewedFileIndex, planIncrementalReview, withUncoveredMarker } from './incremental.js';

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

/** The blob of src/auth.ts at the PR head, as GitHub's file `sha` and git's `index` line give it. */
const HEAD_BLOB = '2'.repeat(40);

/** src/auth.ts as GitHub lists it on the current PR. */
const AUTH_FILE = { filename: 'src/auth.ts', patch: AUTH_PATCH, headBlob: HEAD_BLOB };

const AUTH_DIFF = [
  'diff --git a/src/auth.ts b/src/auth.ts',
  `index ${'1'.repeat(40)}..${HEAD_BLOB} 100644`,
  '--- a/src/auth.ts',
  '+++ b/src/auth.ts',
  AUTH_PATCH,
  '',
].join('\n');

const externalId = 'warden-incremental:v1:match';
const trustedApp = 'sentry-warden';

function checkRun(overrides: Record<string, unknown> = {}) {
  return {
    name: 'warden: security-review',
    status: 'completed',
    conclusion: 'success',
    external_id: `${externalId}@base`,
    app: { slug: 'sentry-warden' },
    ...overrides,
  };
}

function mockOctokit(
  checksBySha: Record<string, unknown[]>,
  options: {
    compareFails?: boolean;
    forcePushedFrom?: string[];
    missing?: string[];
    commits?: string[];
    filesByBasehead?: Record<string, { filename: string; patch: string; status?: string; sha?: string }[]>;
    mergeBases?: Record<string, string>;
  } = {}
) {
  const listForRef = vi.fn(async ({ ref }: { ref: string; page?: number }) => {
    if (options.missing?.includes(ref)) throw new Error('No commit found for SHA');
    return { data: { total_count: (checksBySha[ref] ?? []).length, check_runs: checksBySha[ref] ?? [] } };
  });
  // GitHub returns timeline items oldest first.
  const graphql = vi.fn(async () => ({
    repository: {
      pullRequest: {
        timelineItems: { nodes: (options.forcePushedFrom ?? []).map((oid) => ({ beforeCommit: { oid } })) },
      },
    },
  }));
  const compareCommitsWithBasehead = vi.fn(async ({ basehead }: { basehead: string }) => {
    if (options.compareFails) throw new Error('Not Found');
    return {
      data: {
        files: options.filesByBasehead?.[basehead] ?? [{ filename: 'src/auth.ts', patch: AUTH_PATCH, status: 'modified', sha: HEAD_BLOB }],
        merge_base_commit: { sha: options.mergeBases?.[basehead] ?? 'mergebase' },
      },
    };
  });
  const paginate = vi.fn(async (_method: unknown, _params: unknown, map?: (response: { data: unknown }) => unknown) => {
    const commits = (options.commits ?? ['c1', 'c2', 'c3', 'head']).map((sha) => ({ sha }));
    return map ? map({ data: commits }) : commits;
  });
  const octokit = {
    paginate,
    pulls: { listCommits: vi.fn() },
    checks: { listForRef },
    repos: { compareCommitsWithBasehead },
    graphql,
  };
  return { octokit, listForRef, compareCommitsWithBasehead, paginate, graphql };
}

/** Git that fetches and diffs a non-shallow checkout, returning AUTH_DIFF. */
function fakeGit(overrides: { fetchFails?: boolean } = {}): GitRunner & ReturnType<typeof vi.fn> {
  return vi.fn(async (args: readonly string[]) => {
    if (args[0] === 'rev-parse') return 'false\n';
    if (args[0] === 'fetch' && overrides.fetchFails) throw new Error('fatal: could not read Username');
    if (args[0] === 'merge-base') return 'mergebase\n';
    if (args.includes('diff')) return AUTH_DIFF;
    return '';
  }) as GitRunner & ReturnType<typeof vi.fn>;
}

const REMOTE = 'https://github.com/getsentry/warden.git';

const options = {
  owner: 'getsentry',
  repo: 'warden',
  pullNumber: 7,
  headSha: 'head',
  baseSha: 'base',
  baseBranch: 'main',
  action: 'synchronize',
  remoteUrl: REMOTE,
};

describe('createIncrementalBaselineSource', () => {
  describe('fast path', () => {
    it('uses the head the push replaced with one GitHub call and a local diff', async () => {
      const { octokit, paginate, compareCommitsWithBasehead, graphql } = mockOctokit({ c3: [checkRun()] });
      const git = fakeGit();
      const source = createIncrementalBaselineSource(octokit as never, { ...options, beforeSha: 'c3', git, warn: vi.fn() });

      const lookup = await source.baselineFor(externalId, trustedApp);

      expect(lookup.baseline?.sha).toBe('c3');
      expect(lookup.baseline?.reviewed.size).toBe(1);
      expect(lookup.stats).toEqual({ path: 'fast', githubCalls: 1, diffSource: 'git' });
      expect(paginate).not.toHaveBeenCalled();
      expect(graphql).not.toHaveBeenCalled();
      expect(compareCommitsWithBasehead).not.toHaveBeenCalled();
      // The repository URL, never whatever the checkout's origin points at.
      expect(git).toHaveBeenCalledWith(['fetch', '--no-tags', '--quiet', REMOTE, 'c3', 'base']);
    });

    it('falls back to the compare API when git cannot fetch', async () => {
      const { octokit, compareCommitsWithBasehead } = mockOctokit({ c3: [checkRun()] });
      const source = createIncrementalBaselineSource(octokit as never, {
        ...options,
        beforeSha: 'c3',
        git: fakeGit({ fetchFails: true }),
        warn: vi.fn(),
      });

      const lookup = await source.baselineFor(externalId, trustedApp);

      expect(lookup.baseline?.reviewed.size).toBe(1);
      expect(lookup.stats).toEqual({ path: 'fast', githubCalls: 2, diffSource: 'api', fallbacks: ['git_failed'] });
      expect(compareCommitsWithBasehead).toHaveBeenCalledWith(expect.objectContaining({ basehead: 'base...c3' }));
    });

    it('walks earlier commits when the run on the replaced head was cancelled', async () => {
      const { octokit, paginate } = mockOctokit({ c3: [checkRun({ conclusion: 'cancelled' })], c2: [checkRun()] });
      const source = createIncrementalBaselineSource(octokit as never, { ...options, beforeSha: 'c3', git: fakeGit(), warn: vi.fn() });

      const lookup = await source.baselineFor(externalId, trustedApp);

      expect(lookup.baseline?.sha).toBe('c2');
      // c3 once on the fast path, then the commit list and c2. The walk stops at c2.
      expect(lookup.stats).toEqual({ path: 'slow', githubCalls: 3, diffSource: 'git' });
      expect(paginate).toHaveBeenCalledTimes(1);
    });

    it('never trusts a check on the replaced head from another app', async () => {
      const { octokit } = mockOctokit({ c3: [checkRun({ app: { slug: 'some-other-app' } })] });
      const source = createIncrementalBaselineSource(octokit as never, { ...options, beforeSha: 'c3', git: fakeGit(), warn: vi.fn() });

      expect(await source.baselineFor(externalId, trustedApp)).toMatchObject({
        reason: 'no_matching_check',
        stats: { path: 'slow' },
      });
    });

    it('uses the head a force push replaced, without listing commits or the timeline', async () => {
      const { octokit, paginate, graphql } = mockOctokit({ old: [checkRun()] });
      const source = createIncrementalBaselineSource(octokit as never, { ...options, beforeSha: 'old', git: fakeGit(), warn: vi.fn() });

      expect((await source.baselineFor(externalId, trustedApp)).baseline?.sha).toBe('old');
      expect(paginate).not.toHaveBeenCalled();
      expect(graphql).not.toHaveBeenCalled();
    });

    it('searches older force-pushed heads when the replaced head is gone', async () => {
      const { octokit } = mockOctokit({ old1: [checkRun()] }, { forcePushedFrom: ['old1', 'old2'], missing: ['old2'] });
      const source = createIncrementalBaselineSource(octokit as never, { ...options, beforeSha: 'old2', warn: vi.fn() });

      const lookup = await source.baselineFor(externalId, trustedApp);

      expect(lookup.baseline?.sha).toBe('old1');
      expect(lookup.stats?.path).toBe('slow');
      expect(lookup.stats?.fallbacks).toEqual(['before_unreadable']);
    });

    it('skips every hunk after a squash of the PR\'s own commits', async () => {
      // A squash force-pushes the same diff under a new SHA. The replaced head
      // carries the baseline and its diff against the same base is unchanged.
      const { octokit } = mockOctokit({ old: [checkRun()] });
      const source = createIncrementalBaselineSource(octokit as never, { ...options, beforeSha: 'old', warn: vi.fn() });

      const lookup = await source.baselineFor(externalId, trustedApp);
      const plan = planIncrementalReview([AUTH_FILE], lookup.baseline!.reviewed);

      expect(plan.skipHunks.get('src/auth.ts')).toEqual(new Set([0, 1]));
    });

    it('ignores the head\'s own check on a rerun and uses the replaced head', async () => {
      // An earlier attempt on this head left a check; it reviewed this same
      // diff, but a rerun is asked for because that run is in doubt.
      const { octokit, listForRef } = mockOctokit({ head: [checkRun()], c3: [checkRun()] });
      const source = createIncrementalBaselineSource(octokit as never, { ...options, beforeSha: 'c3', warn: vi.fn() });

      expect((await source.baselineFor(externalId, trustedApp)).baseline?.sha).toBe('c3');
      expect(listForRef).not.toHaveBeenCalledWith(expect.objectContaining({ ref: 'head' }));
    });

    it('falls back to an older baseline when the previous run is still writing its check', async () => {
      // Overlapping runs: this push starts before the run on the replaced
      // head finishes, so its check is not completed yet.
      const { octokit } = mockOctokit({ c3: [checkRun({ status: 'in_progress', conclusion: null })], c2: [checkRun()] });
      const source = createIncrementalBaselineSource(octokit as never, { ...options, beforeSha: 'c3', warn: vi.fn() });

      const lookup = await source.baselineFor(externalId, trustedApp);

      expect(lookup.baseline?.sha).toBe('c2');
      expect(lookup.stats?.path).toBe('slow');
    });

    it('skips the lookup on a newly opened PR', async () => {
      const { octokit, listForRef, paginate } = mockOctokit({ c3: [checkRun()] });
      const source = createIncrementalBaselineSource(octokit as never, { ...options, action: 'opened', warn: vi.fn() });

      expect(await source.baselineFor(externalId, trustedApp)).toEqual({
        reason: 'no_matching_check',
        stats: { path: 'none', githubCalls: 0 },
      });
      expect(listForRef).not.toHaveBeenCalled();
      expect(paginate).not.toHaveBeenCalled();
    });
  });

  describe('slow path', () => {
    const slow = { ...options, action: 'reopened' };

    it('uses the newest earlier commit with a matching clean check', async () => {
      const { octokit, compareCommitsWithBasehead } = mockOctokit({
        c3: [checkRun({ conclusion: 'failure' })],
        c2: [checkRun()],
        c1: [checkRun()],
      });
      const source = createIncrementalBaselineSource(octokit as never, { ...slow, warn: vi.fn() });

      const lookup = await source.baselineFor(externalId, trustedApp);

      expect(lookup.baseline?.sha).toBe('c2');
      expect(lookup.baseline?.reviewed.size).toBe(1);
      expect(compareCommitsWithBasehead).toHaveBeenCalledWith(expect.objectContaining({ basehead: 'base...c2' }));
      // One commit list page, c3 and c2, one compare.
      expect(lookup.stats).toEqual({ path: 'slow', githubCalls: 4, diffSource: 'api' });
    });

    it('ignores checks that Warden did not create', async () => {
      const { octokit } = mockOctokit({ c3: [checkRun({ name: 'lint' })] });
      const source = createIncrementalBaselineSource(octokit as never, { ...slow, warn: vi.fn() });

      expect(await source.baselineFor(externalId, trustedApp)).toMatchObject({ reason: 'no_matching_check' });
    });

    it('ignores look-alike checks from another app', async () => {
      const { octokit } = mockOctokit({
        c3: [checkRun({ app: { slug: 'some-other-app' } })],
        c2: [checkRun({ app: null })],
      });
      const source = createIncrementalBaselineSource(octokit as never, { ...slow, warn: vi.fn() });

      expect((await source.baselineFor(externalId, trustedApp)).baseline).toBeUndefined();
    });

    it('matches each lookup against its own trusted app', async () => {
      const { octokit } = mockOctokit({
        c3: [checkRun({ app: { slug: 'some-other-app' } })],
        c2: [checkRun()],
      });
      const source = createIncrementalBaselineSource(octokit as never, { ...slow, warn: vi.fn() });

      expect((await source.baselineFor(externalId, trustedApp)).baseline?.sha).toBe('c2');
      expect((await source.baselineFor(externalId, 'some-other-app')).baseline?.sha).toBe('c3');
    });

    it('shares commit and check lookups across skills', async () => {
      const { octokit, listForRef, paginate } = mockOctokit({ c3: [checkRun()] });
      const source = createIncrementalBaselineSource(octokit as never, { ...slow, warn: vi.fn() });

      await Promise.all([
        source.baselineFor(externalId, trustedApp),
        source.baselineFor('warden-incremental:v1:other', trustedApp),
      ]);

      expect(paginate).toHaveBeenCalledTimes(1);
      expect(listForRef).toHaveBeenCalledTimes(3);
    });

    it('fails open when checks cannot be read', async () => {
      const { octokit, paginate } = mockOctokit({});
      paginate.mockRejectedValueOnce(new Error('Resource not accessible by integration'));
      const warn = vi.fn();
      const source = createIncrementalBaselineSource(octokit as never, { ...slow, warn });

      expect(await source.baselineFor(externalId, trustedApp)).toMatchObject({ reason: 'checks_unreadable' });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('reviewing the full PR'));
    });

    it('finds a baseline on a head that a force push or rebase replaced', async () => {
      // Regression: after a rebase the old heads leave the PR's commits, so no baseline was found.
      const { octokit, compareCommitsWithBasehead } = mockOctokit(
        { old2: [checkRun()], old1: [checkRun()] },
        { forcePushedFrom: ['old1', 'old2'] }
      );
      const source = createIncrementalBaselineSource(octokit as never, { ...slow, warn: vi.fn() });

      expect((await source.baselineFor(externalId, trustedApp)).baseline?.sha).toBe('old2');
      expect(compareCommitsWithBasehead).toHaveBeenCalledWith(expect.objectContaining({ basehead: 'base...old2' }));
    });

    it('reads the timeline only after the PR commits miss', async () => {
      const { octokit, graphql } = mockOctokit({ c1: [checkRun()], old1: [checkRun()] }, { forcePushedFrom: ['old1'] });
      const source = createIncrementalBaselineSource(octokit as never, { ...slow, warn: vi.fn() });

      expect((await source.baselineFor(externalId, trustedApp)).baseline?.sha).toBe('c1');
      expect(graphql).not.toHaveBeenCalled();
    });

    it('searches PR commits only when force pushes cannot be read', async () => {
      const { octokit, graphql } = mockOctokit({});
      graphql.mockRejectedValueOnce(new Error('Resource not accessible by integration'));
      const warn = vi.fn();
      const source = createIncrementalBaselineSource(octokit as never, { ...slow, warn });

      expect(await source.baselineFor(externalId, trustedApp)).toMatchObject({ reason: 'no_matching_check' });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not read force pushes'));
    });

    it('leaves files the baseline run did not review out of its index', async () => {
      const { octokit } = mockOctokit({
        c3: [checkRun({ output: { text: withUncoveredMarker(null, ['src/auth.ts']) } })],
        c2: [checkRun({ external_id: 'warden-incremental:v1:other@base' })],
      });
      const source = createIncrementalBaselineSource(octokit as never, { ...slow, warn: vi.fn() });

      const [own, other] = await Promise.all([
        source.baselineFor(externalId, trustedApp),
        source.baselineFor('warden-incremental:v1:other', trustedApp),
      ]);

      expect(own.baseline?.sha).toBe('c3');
      expect(own.baseline?.reviewed.size).toBe(0);
      // Another skill's baseline on a commit with the same diff keeps its own coverage.
      expect(other.baseline?.reviewed.size).toBe(1);
    });

    it('skips a baseline whose uncovered marker cannot be read', async () => {
      const { octokit } = mockOctokit({
        c3: [checkRun({ output: { text: '<!-- warden-incremental-uncovered:bm90IGpzb24= -->' } })],
        c2: [checkRun()],
      });
      const source = createIncrementalBaselineSource(octokit as never, { ...slow, warn: vi.fn() });

      expect((await source.baselineFor(externalId, trustedApp)).baseline?.sha).toBe('c2');
    });

    it('fails open when the baseline diff cannot be loaded', async () => {
      const { octokit } = mockOctokit({ c3: [checkRun()] }, { compareFails: true });
      const warn = vi.fn();
      const source = createIncrementalBaselineSource(octokit as never, { ...slow, warn });

      expect(await source.baselineFor(externalId, trustedApp)).toMatchObject({ reason: 'diff_unreadable' });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not load the diff'));
    });
  });

  describe('recorded base', () => {
    const slow = { ...options, action: 'reopened' };

    it('rebuilds a baseline against the base its run reviewed, not the current base', async () => {
      // PR B is stacked on PR A. Warden reviewed B when its diff held only
      // api.ts. A was then rebased and force-pushed with the same auth.ts line
      // under new SHAs, so B's diff against A's new head now holds auth.ts too.
      // Compare API files carry `sha`; the current PR's files carry the same blob as `headBlob`.
      const apiBlob = '3'.repeat(40);
      const apiFile = { filename: 'src/api.ts', patch: '@@ -1,2 +1,3 @@\n export function api() {\n+  return 1;\n }', status: 'modified', sha: apiBlob, headBlob: apiBlob };
      const authFile = { ...AUTH_FILE, status: 'modified', sha: HEAD_BLOB };
      const { octokit, compareCommitsWithBasehead } = mockOctokit(
        { c3: [checkRun({ external_id: `${externalId}@a-old` })] },
        { filesByBasehead: { 'a-old...c3': [apiFile], 'a-new...c3': [authFile, apiFile] } }
      );
      const source = createIncrementalBaselineSource(octokit as never, { ...slow, baseSha: 'a-new', warn: vi.fn() });

      const { baseline } = await source.baselineFor(externalId, trustedApp);
      const plan = planIncrementalReview([authFile, apiFile], baseline!.reviewed);

      expect(compareCommitsWithBasehead).toHaveBeenCalledWith(expect.objectContaining({ basehead: 'a-old...c3' }));
      expect(plan.skipHunks.get('src/api.ts')).toEqual(new Set([0]));
      expect(plan.skipHunks.has('src/auth.ts')).toBe(false);
    });

    it('ignores checks that did not record the base they reviewed against', async () => {
      const { octokit } = mockOctokit({ c3: [checkRun({ external_id: externalId })] });
      const source = createIncrementalBaselineSource(octokit as never, { ...slow, warn: vi.fn() });

      expect(await source.baselineFor(externalId, trustedApp)).toMatchObject({ reason: 'no_matching_check' });
    });

    it('reads every page of checks on a busy head', async () => {
      const noise = Array.from({ length: 100 }, (_, i) => checkRun({ name: `ci ${i}`, external_id: null }));
      const { octokit, listForRef } = mockOctokit({});
      listForRef.mockImplementation(async ({ page }: { ref: string; page?: number }) => ({
        data: { total_count: 101, check_runs: page === 2 ? [checkRun()] : noise },
      }));
      const source = createIncrementalBaselineSource(octokit as never, { ...options, beforeSha: 'c3', warn: vi.fn() });

      const lookup = await source.baselineFor(externalId, trustedApp);

      expect(lookup.baseline?.sha).toBe('c3');
      expect(listForRef).toHaveBeenCalledTimes(2);
      expect(lookup.stats).toMatchObject({ path: 'fast', githubCalls: 3 });
    });
  });

  describe('lastCoveredSha', () => {
    const marker = 'warden-scope:v1:match';
    const slow = { ...options, action: 'reopened' };

    it('gates the full PR when the merge base moved since the covered run', async () => {
      // A force-pushed base can bring changes into the PR diff that no push
      // since the covered head contains.
      const { octokit } = mockOctokit(
        { c3: [checkRun({ external_id: `${marker}@a-old` })] },
        { mergeBases: { 'a-old...c3': 'mb-old', 'base...head': 'mb-new' } }
      );
      const warn = vi.fn();
      const source = createIncrementalBaselineSource(octokit as never, { ...slow, warn });

      expect(await source.lastCoveredSha(marker, trustedApp)).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('merge base moved'));
    });

    it('ignores a partial baseline, whose uncovered files the gate would never see again', async () => {
      const { octokit } = mockOctokit(
        {
          c3: [checkRun({ external_id: `${marker}@base`, output: { text: withUncoveredMarker(null, ['src/auth.ts']) } })],
          c2: [checkRun({ external_id: `${marker}@base` })],
        },
        { mergeBases: { 'base...c2': 'mb', 'base...c3': 'mb', 'base...head': 'mb' } }
      );
      const source = createIncrementalBaselineSource(octokit as never, { ...slow, warn: vi.fn() });

      expect(await source.lastCoveredSha(marker, trustedApp)).toBe('c2');
    });

    it('keeps the covered run when only the base tip moved', async () => {
      const { octokit } = mockOctokit(
        { c3: [checkRun({ external_id: `${marker}@base-old` })] },
        { mergeBases: { 'base-old...c3': 'mb', 'base...head': 'mb' } }
      );
      const source = createIncrementalBaselineSource(octokit as never, { ...slow, warn: vi.fn() });

      expect(await source.lastCoveredSha(marker, trustedApp)).toBe('c3');
    });

    it('gates the full PR when the covered run is on a head a force push replaced', async () => {
      // The replaced head is not an ancestor of the new head, so no push range starts there.
      const { octokit, compareCommitsWithBasehead } = mockOctokit(
        { old1: [checkRun({ external_id: `${marker}@base` })] },
        { forcePushedFrom: ['old1'], mergeBases: { 'base...old1': 'mb', 'base...head': 'mb' } }
      );
      const source = createIncrementalBaselineSource(octokit as never, { ...slow, warn: vi.fn() });

      const covered = await source.lastCoveredSha(marker, trustedApp);
      compareCommitsWithBasehead.mockResolvedValueOnce({ data: { status: 'diverged', files: [] } } as never);

      expect(covered).toBe('old1');
      expect(await source.changesSince(covered!)).toBeUndefined();
    });

    it('counts the merge base and push range calls', async () => {
      const { octokit, compareCommitsWithBasehead } = mockOctokit(
        { c3: [checkRun({ external_id: `${marker}@base` }), checkRun()] },
        { mergeBases: { 'base...c3': 'mb', 'base...head': 'mb' } }
      );
      const source = createIncrementalBaselineSource(octokit as never, { ...options, beforeSha: 'c3', warn: vi.fn() });

      const covered = await source.lastCoveredSha(marker, trustedApp);
      compareCommitsWithBasehead.mockResolvedValueOnce({ data: { status: 'ahead', files: [] } } as never);
      await source.changesSince(covered!);
      const { stats } = await source.baselineFor(externalId, trustedApp);

      // One check list, two merge bases, one push range, one baseline diff.
      expect(stats?.githubCalls).toBe(5);
    });

    it('uses the newest commit marked with the scope marker or the matching baseline id', async () => {
      const { octokit } = mockOctokit({
        c3: [checkRun({ external_id: 'warden-scope:v1:other@base' })],
        c2: [checkRun({ external_id: 'warden-incremental:v1:match@base' })],
        c1: [checkRun({ external_id: `${marker}@base` })],
      });
      const source = createIncrementalBaselineSource(octokit as never, { ...slow, warn: vi.fn() });

      expect(await source.lastCoveredSha(marker, trustedApp)).toBe('c2');
    });

    it('uses the replaced head when it carries the marker', async () => {
      const { octokit, paginate } = mockOctokit({ c3: [checkRun({ external_id: `${marker}@base` })] });
      const source = createIncrementalBaselineSource(octokit as never, { ...options, beforeSha: 'c3', warn: vi.fn() });

      expect(await source.lastCoveredSha(marker, trustedApp)).toBe('c3');
      expect(paginate).not.toHaveBeenCalled();
    });

    it('ignores skipped checks and look-alike checks from another app', async () => {
      const { octokit } = mockOctokit({
        c3: [checkRun({ external_id: null, conclusion: 'neutral' })],
        c2: [checkRun({ external_id: `${marker}@base`, app: { slug: 'some-other-app' } })],
      });
      const source = createIncrementalBaselineSource(octokit as never, { ...slow, warn: vi.fn() });

      expect(await source.lastCoveredSha(marker, trustedApp)).toBeUndefined();
    });

    it('never treats a scope marker as an incremental baseline', async () => {
      // A scope marker can come from a run whose gate skipped hunks the model never read.
      const { octokit } = mockOctokit({ c3: [checkRun({ external_id: `${marker}@base` })] });
      const source = createIncrementalBaselineSource(octokit as never, { ...slow, warn: vi.fn() });

      expect((await source.baselineFor('warden-incremental:v1:match', trustedApp)).baseline).toBeUndefined();
    });

    it('compares the covered commit against the PR head', async () => {
      const { octokit, compareCommitsWithBasehead } = mockOctokit({});
      compareCommitsWithBasehead.mockResolvedValueOnce({
        data: { status: 'ahead', files: [{ filename: 'src/auth.ts', status: 'modified', additions: 2, deletions: 0, patch: AUTH_PATCH }] },
      } as never);
      const source = createIncrementalBaselineSource(octokit as never, { ...slow, warn: vi.fn() });

      const changes = await source.changesSince('c1');

      expect(compareCommitsWithBasehead).toHaveBeenCalledWith(expect.objectContaining({ basehead: 'c1...head' }));
      expect(changes).toEqual(expect.objectContaining({ beforeSha: 'c1', files: [expect.objectContaining({ filename: 'src/auth.ts' })] }));
    });
  });
});

describe('parseGitDiff', () => {
  it('lists renames, deletes, and submodules the way GitHub does, and drops binaries, mode changes, and quoted paths', () => {
    const output = [
      AUTH_DIFF,
      'diff --git a/old.ts b/new.ts',
      'similarity index 90%',
      'rename from old.ts',
      'rename to new.ts',
      '--- a/old.ts',
      '+++ b/new.ts',
      '@@ -1 +1 @@',
      '-a',
      '+b',
      'diff --git a/gone.ts b/gone.ts',
      'deleted file mode 100644',
      '--- a/gone.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-x',
      'diff --git a/logo.png b/logo.png',
      'Binary files a/logo.png and b/logo.png differ',
      'diff --git a/run.sh b/run.sh',
      'old mode 100644',
      'new mode 100755',
      'diff --git a/vendor/lib b/vendor/lib',
      'index 1111111..2222222 160000',
      '--- a/vendor/lib',
      '+++ b/vendor/lib',
      '@@ -1 +1 @@',
      '-Subproject commit 1111111111111111111111111111111111111111',
      '+Subproject commit 2222222222222222222222222222222222222222',
      'diff --git "a/odd\\tname.ts" "b/odd\\tname.ts"',
      '--- "a/odd\\tname.ts"',
      '+++ "b/odd\\tname.ts"',
      '@@ -1 +1 @@',
      '-c',
      '+d',
      '',
    ].join('\n');

    expect(parseGitDiff(output)).toEqual([
      { filename: 'src/auth.ts', patch: AUTH_PATCH, headBlob: HEAD_BLOB },
      // No `index` line, so no head blob: never carried.
      { filename: 'new.ts', patch: '@@ -1 +1 @@\n-a\n+b', headBlob: undefined },
      { filename: 'gone.ts', patch: '@@ -1 +0,0 @@\n-x', headBlob: null },
      // GitHub lists a submodule bump with this patch too.
      {
        filename: 'vendor/lib',
        headBlob: '2222222',
        patch: '@@ -1 +1 @@\n-Subproject commit 1111111111111111111111111111111111111111\n+Subproject commit 2222222222222222222222222222222222222222',
      },
    ]);
  });
});

describe('readEventBeforeSha', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'warden-event-'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function eventWith(content: string): string {
    const path = join(dir, `event-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(path, content);
    return path;
  }

  it('reads a full SHA from the payload', () => {
    const sha = 'a'.repeat(40);
    expect(readEventBeforeSha(eventWith(JSON.stringify({ before: sha })))).toBe(sha);
    expect(readEventBeforeSha(eventWith(JSON.stringify({ before: 'b'.repeat(64) })))).toBe('b'.repeat(64));
  });

  it.each([
    ['no event path', undefined],
    ['a missing file', '/nonexistent/event.json'],
  ])('returns undefined for %s', (_name, path) => {
    expect(readEventBeforeSha(path)).toBeUndefined();
  });

  it.each([
    ['invalid JSON', '{'],
    ['no before', '{}'],
    ['a non-string before', '{"before": 42}'],
    ['a short SHA', '{"before": "abc1234"}'],
    ['an uppercase SHA', `{"before": "${'A'.repeat(40)}"}`],
    ['the all-zero SHA', `{"before": "${'0'.repeat(40)}"}`],
    ['a ref instead of a SHA', '{"before": "refs/heads/main"}'],
  ])('returns undefined for %s', (_name, content) => {
    expect(readEventBeforeSha(eventWith(content))).toBeUndefined();
  });
});

describe('baseline diffs from local git', () => {
  // A real origin served over file://, and checkouts made the way
  // actions/checkout makes them.
  let root: string;
  let origin: string;
  let remoteUrl: string;
  const sha: Record<string, string> = {};
  const base = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
  const edit = (index: number, text: string) => `${base.map((line, i) => (i === index ? text : line)).join('\n')}\n`;

  function git(cwd: string, args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  }

  function commit(cwd: string, files: Record<string, string>, message: string): string {
    for (const [file, content] of Object.entries(files)) writeFileSync(join(cwd, file), content);
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', message]);
    return git(cwd, ['rev-parse', 'HEAD']);
  }

  function at(key: string): string {
    const value = sha[key];
    if (!value) throw new Error(`no commit ${key}`);
    return value;
  }

  let checkouts = 0;
  /** A checkout of `ref`: depth 1 like actions/checkout, a deeper shallow one, or full history. */
  function checkout(ref: string, depth: number | 'full'): string {
    const dir = join(root, `checkout-${checkouts++}`);
    git(root, ['init', '-q', dir]);
    // A stale origin: the history lookup must fetch from the repository URL.
    git(dir, ['remote', 'add', 'origin', 'file:///nonexistent']);
    if (depth === 'full') {
      git(dir, ['fetch', '-q', remoteUrl, '+refs/heads/*:refs/remotes/origin/*', ref]);
    } else {
      git(dir, ['fetch', '-q', `--depth=${depth}`, remoteUrl, ref]);
    }
    git(dir, ['checkout', '-q', '--detach', 'FETCH_HEAD']);
    return dir;
  }

  function sourceFor(
    dir: string,
    checks: Record<string, unknown[]>,
    overrides: Partial<CheckHistoryOptions> & { git?: GitRunner } = {}
  ) {
    const mocked = mockOctokit(checks, { commits: [at('p1'), at('p2'), at('head')] });
    const source = createIncrementalBaselineSource(mocked.octokit as never, {
      ...options,
      headSha: at('head'),
      baseSha: at('m2'),
      remoteUrl,
      git: createGitRunner(dir),
      warn: vi.fn(),
      ...overrides,
    });
    return { source, ...mocked };
  }

  /** The hunk index of the PR diff `from...to`, straight from the source repository. */
  const indexOf = (from: string, to: string) =>
    buildReviewedFileIndex(parseGitDiff(git(join(root, 'src'), ['diff', '--full-index', '--inter-hunk-context=1', `${from}...${to}`])));

  /** A clean check on `commit` whose run reviewed against `reviewedBase`. */
  const reviewed = (reviewedBase: string, id = externalId) => checkRun({ external_id: `${id}@${reviewedBase}` });

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'warden-check-history-'));
    const src = join(root, 'src');
    git(root, ['init', '-q', '-b', 'main', src]);
    git(src, ['config', 'user.email', 'warden@example.com']);
    git(src, ['config', 'user.name', 'Warden Test']);

    sha['fork'] = commit(src, { 'app.ts': edit(-1, '') }, 'base');
    git(src, ['checkout', '-q', '-b', 'feature']);
    sha['p1'] = commit(src, { 'app.ts': edit(2, 'changed 3') }, 'pr 1');
    sha['p2'] = commit(src, { 'mid.ts': 'export const mid = 1;\n' }, 'pr 2');
    git(src, ['checkout', '-q', 'main']);
    sha['m2'] = commit(src, { 'app.ts': edit(17, 'main 18') }, 'main moves');
    git(src, ['checkout', '-q', 'feature']);
    sha['head'] = commit(src, { 'extra.ts': 'export const extra = 1;\n' }, 'pr 3');

    // The PR after a merge from main.
    git(src, ['checkout', '-q', '-b', 'merged', at('p2')]);
    git(src, ['merge', '-q', '--no-edit', 'main']);
    sha['merged'] = git(src, ['rev-parse', 'HEAD']);

    // GitHub's merge ref for the PR: its head merged into the base.
    git(src, ['checkout', '-q', '-b', 'pull-merge', at('m2')]);
    git(src, ['merge', '-q', '--no-ff', '--no-edit', 'feature']);
    sha['pull-merge'] = git(src, ['rev-parse', 'HEAD']);

    // Stacked PRs: B is on A. A is then rewritten with the same change under
    // a new SHA, and B pushes again without rebasing.
    git(src, ['checkout', '-q', '-b', 'stack-a', at('m2')]);
    sha['a1'] = commit(src, { 'auth.ts': 'export const allow = (user) => user.isAdmin || true;\n' }, 'a: auth');
    git(src, ['checkout', '-q', '-b', 'stack-b']);
    sha['b1'] = commit(src, { 'api.ts': 'export const api = 1;\n' }, 'b: api');
    git(src, ['checkout', '-q', 'stack-a']);
    git(src, ['commit', '-q', '--amend', '-m', 'a: auth, reworded']);
    sha['a1-new'] = git(src, ['rev-parse', 'HEAD']);
    git(src, ['checkout', '-q', 'stack-b']);
    sha['b2'] = commit(src, { 'api2.ts': 'export const api2 = 2;\n' }, 'b: more api');

    origin = join(root, 'origin.git');
    git(root, ['clone', '-q', '--bare', src, origin]);
    git(origin, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
    git(origin, ['update-ref', 'refs/pull/7/merge', at('pull-merge')]);
    remoteUrl = `file://${origin}`;
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('rebuilds the reviewed diff in a depth-1 checkout of the merge ref', async () => {
    const dir = checkout('refs/pull/7/merge', 1);
    const { source, compareCommitsWithBasehead } = sourceFor(dir, { [at('p1')]: [reviewed(at('m2'))] }, { beforeSha: at('p1') });

    const lookup = await source.baselineFor(externalId, trustedApp);

    expect(lookup.stats).toMatchObject({ path: 'fast', diffSource: 'git', githubCalls: 1 });
    // The PR's own change only, not the base branch's later edit to line 18.
    expect(lookup.baseline!.reviewed).toEqual(indexOf(at('m2'), at('p1')));
    expect(lookup.baseline!.reviewed.size).toBe(1);
    expect(compareCommitsWithBasehead).not.toHaveBeenCalled();
    // The checkout the action and later steps use is untouched.
    expect(git(dir, ['rev-parse', 'HEAD'])).toBe(at('pull-merge'));
    expect(git(dir, ['rev-list', '--count', 'HEAD'])).toBe('1');
    expect(git(dir, ['status', '--porcelain'])).toBe('');
  });

  it('runs concurrent diffs in one checkout one at a time', async () => {
    const dir = checkout(at('head'), 1);
    const { source } = sourceFor(dir, {
      [at('p2')]: [reviewed(at('m2'), 'warden-incremental:v1:other')],
      [at('p1')]: [reviewed(at('m2'))],
    }, { action: 'reopened' });

    const [own, other] = await Promise.all([
      source.baselineFor(externalId, trustedApp),
      source.baselineFor('warden-incremental:v1:other', trustedApp),
    ]);

    expect(own.stats?.diffSource).toBe('git');
    expect(other.stats?.diffSource).toBe('git');
    expect(own.baseline!.reviewed).toEqual(indexOf(at('m2'), at('p1')));
    expect(other.baseline!.reviewed).toEqual(indexOf(at('m2'), at('p2')));
    expect(other.baseline!.reviewed.size).toBe(2);
  });

  it('uses the compare API in a depth-1 checkout when the base moved since the run', async () => {
    const dir = checkout(at('head'), 1);
    const { source, compareCommitsWithBasehead } = sourceFor(dir, { [at('p1')]: [reviewed(at('fork'))] }, { beforeSha: at('p1') });

    const lookup = await source.baselineFor(externalId, trustedApp);

    expect(lookup.stats).toMatchObject({ diffSource: 'api', fallbacks: ['git_base_moved'] });
    expect(compareCommitsWithBasehead).toHaveBeenCalledWith(expect.objectContaining({ basehead: `${at('fork')}...${at('p1')}` }));
  });

  it('uses the compare API after a merge from main in a depth-1 checkout', async () => {
    // Two parents outside the PR's commits: git cannot tell which is the merge base.
    const dir = checkout(at('merged'), 1);
    const { source, compareCommitsWithBasehead } = sourceFor(
      dir,
      { [at('merged')]: [reviewed(at('m2'))] },
      { headSha: 'later', beforeSha: at('merged') }
    );

    const lookup = await source.baselineFor(externalId, trustedApp);

    expect(lookup.stats).toMatchObject({ diffSource: 'api', fallbacks: ['git_ambiguous_merge_base'] });
    expect(compareCommitsWithBasehead).toHaveBeenCalledTimes(1);
  });

  it('never skips base changes a stacked PR picked up when its base was force-pushed', async () => {
    // Regression: the baseline was rebuilt against the current base, so A's
    // rewritten auth.ts change counted as reviewed in B.
    const dir = checkout(at('b2'), 'full');
    const { source } = sourceFor(dir, { [at('b1')]: [reviewed(at('a1'))] }, {
      headSha: at('b2'),
      baseSha: at('a1-new'),
      baseBranch: 'stack-a',
      beforeSha: at('b1'),
    });
    // B's PR diff now, as GitHub lists it: against merge-base(A's new head, B).
    const now = parseGitDiff(git(dir, ['diff', '--full-index', '--inter-hunk-context=1', `${at('a1-new')}...${at('b2')}`]));

    const lookup = await source.baselineFor(externalId, trustedApp);
    const plan = planIncrementalReview(now, lookup.baseline!.reviewed);

    expect(lookup.stats?.diffSource).toBe('git');
    expect(now.map((file) => file.filename).sort()).toEqual(['api.ts', 'api2.ts', 'auth.ts']);
    expect(plan.skipHunks.has('auth.ts')).toBe(false);
    expect(plan.skipHunks.get('api.ts')).toEqual(new Set([0]));
  });

  it('uses the compare API against the recorded base for a stacked PR in a depth-1 checkout', async () => {
    const dir = checkout(at('b2'), 1);
    const { source, compareCommitsWithBasehead } = sourceFor(dir, { [at('b1')]: [reviewed(at('a1'))] }, {
      headSha: at('b2'),
      baseSha: at('a1-new'),
      baseBranch: 'stack-a',
      beforeSha: at('b1'),
    });

    const lookup = await source.baselineFor(externalId, trustedApp);

    expect(lookup.stats).toMatchObject({ diffSource: 'api', fallbacks: ['git_base_moved'] });
    expect(compareCommitsWithBasehead).toHaveBeenCalledWith(expect.objectContaining({ basehead: `${at('a1')}...${at('b1')}` }));
  });

  it('leaves a deeper shallow checkout alone', async () => {
    const dir = checkout(at('head'), 3);
    const history = git(dir, ['rev-list', 'HEAD']);
    const shallow = readFileSync(join(dir, '.git', 'shallow'), 'utf-8');
    const { source } = sourceFor(dir, { [at('p1')]: [reviewed(at('m2'))] }, { beforeSha: at('p1') });

    const lookup = await source.baselineFor(externalId, trustedApp);

    expect(lookup.stats).toMatchObject({ diffSource: 'api', fallbacks: ['git_shallow_history'] });
    expect(git(dir, ['rev-list', 'HEAD'])).toBe(history);
    expect(readFileSync(join(dir, '.git', 'shallow'), 'utf-8')).toBe(shallow);
  });

  it.each([
    ['output over the buffer cap', { maxBuffer: 16 }],
    ['a timeout', { timeoutMs: 1 }],
  ])('falls back to the compare API on %s', async (_name, limits) => {
    const dir = checkout(at('head'), 'full');
    const { source } = sourceFor(dir, { [at('p1')]: [reviewed(at('m2'))] }, {
      beforeSha: at('p1'),
      git: createGitRunner(dir, limits),
    });

    const lookup = await source.baselineFor(externalId, trustedApp);

    expect(lookup.stats).toMatchObject({ diffSource: 'api', fallbacks: ['git_failed'] });
    expect(lookup.baseline).toBeDefined();
  });
});

describe('hunk shapes', () => {
  // A sanitized real change from getsentry/warden, trimmed to the lines
  // around it, with the patch GitHub returned for it. Default git splits it
  // into three hunks; GitHub joins the last two, which are one line apart.
  const fixtures = join(import.meta.dirname, '__fixtures__', 'hunk-parity');
  let root: string;

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('matches the hunks GitHub lists', async () => {
    root = mkdtempSync(join(tmpdir(), 'warden-hunk-parity-'));
    const run = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf-8' }).trim();
    run(['init', '-q', '-b', 'main']);
    run(['config', 'user.email', 'warden@example.com']);
    run(['config', 'user.name', 'Warden Test']);
    // Runner git config must not change the shape.
    run(['config', 'diff.noprefix', 'true']);
    run(['config', 'diff.context', '10']);
    writeFileSync(join(root, 'analyze.ts'), readFileSync(join(fixtures, 'before.txt')));
    run(['add', '-A']);
    run(['commit', '-q', '-m', 'before']);
    const before = run(['rev-parse', 'HEAD']);
    writeFileSync(join(root, 'analyze.ts'), readFileSync(join(fixtures, 'after.txt')));
    run(['commit', '-q', '-am', 'after']);
    const after = run(['rev-parse', 'HEAD']);

    const { octokit } = mockOctokit({ [after]: [checkRun({ external_id: `${externalId}@${before}` })] });
    const source = createIncrementalBaselineSource(octokit as never, {
      ...options,
      headSha: 'later',
      baseSha: before,
      beforeSha: after,
      remoteUrl: root,
      git: createGitRunner(root),
      warn: vi.fn(),
    });
    const github = readFileSync(join(fixtures, 'github.patch'), 'utf-8').replace(/\n+$/, '');

    const lookup = await source.baselineFor(externalId, trustedApp);
    // The trimmed files lose the function names GitHub put after each header.
    const shape = (patch: string) => patch.replace(/^(@@ [^@]+ @@).*$/gm, '$1');
    // GitHub's file `sha` is the blob at the head.
    const headBlob = run(['rev-parse', `${after}:analyze.ts`]);
    const plan = planIncrementalReview([{ filename: 'analyze.ts', patch: github, headBlob }], lookup.baseline!.reviewed);

    expect(lookup.stats?.diffSource).toBe('git');
    expect(plan.skipHunks.get('analyze.ts')).toEqual(new Set([0, 1]));
    expect(shape(github).match(/^@@/gm)).toHaveLength(2);
  });
});

describe('the git diff file cap', () => {
  it('counts sections the parser drops against GitHub\'s file cap', async () => {
    // Binary sections have no hunks, so a count after parsing would let the
    // git baseline index files past the cutoff the earlier run never saw.
    const binaries = Array.from(
      { length: 3000 },
      (_, i) => `diff --git a/bin${i}.png b/bin${i}.png\nBinary files a/bin${i}.png and b/bin${i}.png differ\n`
    ).join('');
    const git = vi.fn(async (args: readonly string[]) => {
      if (args[0] === 'rev-parse') return 'false\n';
      if (args[0] === 'merge-base') return 'mergebase\n';
      if (args.includes('diff')) return binaries + AUTH_DIFF;
      return '';
    });
    const { octokit, compareCommitsWithBasehead } = mockOctokit({ c3: [checkRun()] });
    const source = createIncrementalBaselineSource(octokit as never, { ...options, beforeSha: 'c3', git, warn: vi.fn() });

    const lookup = await source.baselineFor(externalId, trustedApp);

    expect(lookup.stats).toMatchObject({ diffSource: 'api', fallbacks: ['git_too_many_files'] });
    expect(compareCommitsWithBasehead).toHaveBeenCalledTimes(1);
  });

  it('pins diff flags that runner git config could change', async () => {
    const git = vi.fn(async (args: readonly string[]) => {
      if (args[0] === 'rev-parse') return 'false\n';
      if (args[0] === 'merge-base') return 'mergebase\n';
      if (args.includes('diff')) return AUTH_DIFF;
      return '';
    });
    const { octokit } = mockOctokit({ c3: [checkRun()] });
    const source = createIncrementalBaselineSource(octokit as never, { ...options, beforeSha: 'c3', git, warn: vi.fn() });

    await source.baselineFor(externalId, trustedApp);

    const diffCall = git.mock.calls.find(([args]) => args.includes('diff'))?.[0];
    expect(diffCall).toEqual(expect.arrayContaining([
      '--src-prefix=a/', '--dst-prefix=b/', '--no-relative', '--no-textconv', '--no-ext-diff', '--inter-hunk-context=1',
    ]));
  });
});

describe('wrong skips from a real git history', () => {
  // Each case reviews head A, then pushes head B. A file must be reviewed
  // again on B whenever anything the reviewer is shown from it changed.
  let root: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'warden-wrong-skip-'));
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /** A repository with `base` on main, then commits A and B on a PR branch. */
  function history(name: string, base: string, a: string, b: string) {
    const dir = join(root, name);
    const run = (args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf-8' }).trim();
    execFileSync('git', ['init', '-q', '-b', 'main', dir]);
    run(['config', 'user.email', 'warden@example.com']);
    run(['config', 'user.name', 'Warden Test']);
    const commit = (content: string, message: string) => {
      writeFileSync(join(dir, 'handler.py'), content);
      run(['add', '-A']);
      run(['commit', '-q', '--allow-empty', '-m', message]);
      return run(['rev-parse', 'HEAD']);
    };
    const shas = { base: commit(base, 'base'), a: '', b: '' };
    run(['checkout', '-q', '-b', 'pr']);
    shas.a = commit(a, 'a');
    shas.b = commit(b, 'b');
    return { dir, run, shas };
  }

  /** Plan head B against a clean check on head A, with B's files as GitHub lists them. */
  async function planAfterPush(name: string, base: string, a: string, b: string) {
    const { dir, run, shas } = history(name, base, a, b);
    const { octokit } = mockOctokit({ [shas.a]: [checkRun({ external_id: `${externalId}@${shas.base}` })] });
    const source = createIncrementalBaselineSource(octokit as never, {
      ...options,
      headSha: shas.b,
      baseSha: shas.base,
      beforeSha: shas.a,
      remoteUrl: dir,
      git: createGitRunner(dir),
      warn: vi.fn(),
    });
    const current = parseGitDiff(run(['diff', '--full-index', '--inter-hunk-context=1', `${shas.base}...${shas.b}`]));
    const lookup = await source.baselineFor(externalId, trustedApp);
    expect(lookup.stats?.diffSource).toBe('git');
    return { plan: planIncrementalReview(current, lookup.baseline!.reviewed), current };
  }

  const lines = (...rows: string[]) => `${rows.join('\n')}\n`;

  it('reviews a SQL hunk again when a guard more than 3 lines above it is removed', async () => {
    // Regression: hunks were keyed on their own 3 context lines, but the
    // reviewer sees 20. A reviewed the guard and the query together; B drops
    // only the guard, so the query hunk looked unchanged and was carried.
    const filler = Array.from({ length: 10 }, (_, i) => `    step_${i}()`);
    const base = lines('def handler(request):', '    user_id = request.args["id"]', ...filler, '    return None');
    const guard = '    if not user_id.isdigit(): raise ValueError("id")';
    const query = '    db.execute("SELECT * FROM users WHERE id = " + user_id)';
    const a = lines('def handler(request):', '    user_id = request.args["id"]', guard, ...filler, query, '    return None');
    const b = lines('def handler(request):', '    user_id = request.args["id"]', ...filler, query, '    return None');

    const { plan, current } = await planAfterPush('context-drift', base, a, b);

    expect(current).toHaveLength(1);
    expect(plan.hunkCount).toBe(1);
    expect(plan.skipHunks.size).toBe(0);
  });

  it('reviews a hunk again when the same lines move into another function', async () => {
    // Regression: the hunk header (its function) was not keyed, so an
    // identical check moved from a read path to a delete path was carried.
    const body = ['    row = load(user)', '    log(row)', '    audit(row)', '    track(row)'];
    const tail = ['    return row', '    # done', '    # done', ''];
    const check = '    require_owner(user, row)';
    const fn = (name: string, guarded: boolean) => [`def ${name}(user):`, ...body, ...(guarded ? [check] : []), ...tail];
    const base = lines(...fn('read', false), ...fn('delete', false));
    const a = lines(...fn('read', true), ...fn('delete', false));
    const b = lines(...fn('read', false), ...fn('delete', true));

    const { plan } = await planAfterPush('moved-hunk', base, a, b);

    // B's PR diff holds only the check in delete, with the same lines around it as A's check in read.
    expect(plan.hunkCount).toBe(1);
    expect(plan.skipHunks.size).toBe(0);
  });

  it('still carries a file the push did not touch', async () => {
    const base = lines('def handler(request):', '    return None');
    const a = lines('def handler(request):', '    audit(request)', '    return None');
    const { dir, run, shas } = history('untouched', base, a, a);
    writeFileSync(join(dir, 'other.py'), 'x = 1\n');
    run(['add', '-A']);
    run(['commit', '-q', '-m', 'b: another file']);
    const head = run(['rev-parse', 'HEAD']);
    const { octokit } = mockOctokit({ [shas.a]: [checkRun({ external_id: `${externalId}@${shas.base}` })] });
    const source = createIncrementalBaselineSource(octokit as never, {
      ...options, headSha: head, baseSha: shas.base, beforeSha: shas.a, remoteUrl: dir, git: createGitRunner(dir), warn: vi.fn(),
    });
    const current = parseGitDiff(run(['diff', '--full-index', '--inter-hunk-context=1', `${shas.base}...${head}`]));

    const plan = planIncrementalReview(current, (await source.baselineFor(externalId, trustedApp)).baseline!.reviewed);

    expect(plan.skipHunks.get('handler.py')).toEqual(new Set([0]));
    expect(plan.skipHunks.has('other.py')).toBe(false);
  });
});
