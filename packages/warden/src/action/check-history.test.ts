import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createGitRunner,
  createIncrementalBaselineSource,
  createReviewHistory,
  parseGitDiff,
  type GitRunner,
} from './check-history.js';
import { withUncoveredMarker } from './incremental.js';

/** Reviewed hunks in an index, which also holds changes-only and anchor keys. */
function hunkCount(index: ReadonlyMap<string, number> | undefined): number {
  return [...(index?.keys() ?? [])].filter((key) => /^[0-9a-f]{64}$/.test(key)).length;
}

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

const AUTH_DIFF = [
  'diff --git a/src/auth.ts b/src/auth.ts',
  'index 1111111..2222222 100644',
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
    external_id: externalId,
    app: { slug: 'sentry-warden' },
    ...overrides,
  };
}

function mockOctokit(
  checksBySha: Record<string, unknown[]>,
  options: { compareFails?: boolean; forcePushedFrom?: string[]; missing?: string[] } = {}
) {
  const listForRef = vi.fn(async ({ ref }: { ref: string }) => {
    if (options.missing?.includes(ref)) throw new Error('No commit found for SHA');
    return { data: { check_runs: checksBySha[ref] ?? [] } };
  });
  // GitHub returns timeline items oldest first.
  const graphql = vi.fn(async () => ({
    repository: {
      pullRequest: {
        timelineItems: { nodes: (options.forcePushedFrom ?? []).map((oid) => ({ beforeCommit: { oid } })) },
      },
    },
  }));
  const compareCommitsWithBasehead = vi.fn(async () => {
    if (options.compareFails) throw new Error('Not Found');
    return { data: { files: [{ filename: 'src/auth.ts', patch: AUTH_PATCH }] } };
  });
  const paginate = vi.fn(async (_method: unknown, _params: unknown, map?: (response: { data: unknown }) => unknown) => {
    const commits = [{ sha: 'c1' }, { sha: 'c2' }, { sha: 'c3' }, { sha: 'head' }];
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

const options = {
  owner: 'getsentry',
  repo: 'warden',
  pullNumber: 7,
  headSha: 'head',
  baseSha: 'base',
  baseBranch: 'main',
  action: 'synchronize',
};

describe('createIncrementalBaselineSource', () => {
  describe('fast path', () => {
    it('uses the head the push replaced with one GitHub call and a local diff', async () => {
      const { octokit, paginate, compareCommitsWithBasehead, graphql } = mockOctokit({ c3: [checkRun()] });
      const git = fakeGit();
      const source = createIncrementalBaselineSource(octokit as never, { ...options, beforeSha: 'c3', git, warn: vi.fn() });

      const lookup = await source.baselineFor(externalId, trustedApp);

      expect(lookup.baseline?.sha).toBe('c3');
      expect(hunkCount(lookup.baseline?.reviewed)).toBe(2);
      expect(lookup.stats).toEqual({ path: 'fast', githubCalls: 1, diffSource: 'git' });
      expect(paginate).not.toHaveBeenCalled();
      expect(graphql).not.toHaveBeenCalled();
      expect(compareCommitsWithBasehead).not.toHaveBeenCalled();
      expect(git).toHaveBeenCalledWith(['fetch', '--no-tags', '--quiet', 'origin', 'c3', 'base']);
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

      expect(hunkCount(lookup.baseline?.reviewed)).toBe(2);
      expect(lookup.stats).toEqual({ path: 'fast', githubCalls: 2, diffSource: 'api' });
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
      expect(hunkCount(lookup.baseline?.reviewed)).toBe(2);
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
        c2: [checkRun({ external_id: 'warden-incremental:v1:other' })],
      });
      const source = createIncrementalBaselineSource(octokit as never, { ...slow, warn: vi.fn() });

      const [own, other] = await Promise.all([
        source.baselineFor(externalId, trustedApp),
        source.baselineFor('warden-incremental:v1:other', trustedApp),
      ]);

      expect(own.baseline?.sha).toBe('c3');
      expect(hunkCount(own.baseline?.reviewed)).toBe(0);
      // Another skill's baseline on a commit with the same diff keeps its own coverage.
      expect(hunkCount(other.baseline?.reviewed)).toBe(2);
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

  describe('lastCoveredSha', () => {
    const marker = 'warden-scope:v1:match';
    const slow = { ...options, action: 'reopened' };

    it('uses the newest commit marked with the scope marker or the matching baseline id', async () => {
      const { octokit } = mockOctokit({
        c3: [checkRun({ external_id: 'warden-scope:v1:other' })],
        c2: [checkRun({ external_id: 'warden-incremental:v1:match' })],
        c1: [checkRun({ external_id: marker })],
      });
      const source = createIncrementalBaselineSource(octokit as never, { ...slow, warn: vi.fn() });

      expect(await source.lastCoveredSha(marker, trustedApp)).toBe('c2');
    });

    it('uses the replaced head when it carries the marker', async () => {
      const { octokit, paginate } = mockOctokit({ c3: [checkRun({ external_id: marker })] });
      const source = createIncrementalBaselineSource(octokit as never, { ...options, beforeSha: 'c3', warn: vi.fn() });

      expect(await source.lastCoveredSha(marker, trustedApp)).toBe('c3');
      expect(paginate).not.toHaveBeenCalled();
    });

    it('ignores skipped checks and look-alike checks from another app', async () => {
      const { octokit } = mockOctokit({
        c3: [checkRun({ external_id: null, conclusion: 'neutral' })],
        c2: [checkRun({ external_id: marker, app: { slug: 'some-other-app' } })],
      });
      const source = createIncrementalBaselineSource(octokit as never, { ...slow, warn: vi.fn() });

      expect(await source.lastCoveredSha(marker, trustedApp)).toBeUndefined();
    });

    it('never treats a scope marker as an incremental baseline', async () => {
      // A scope marker can come from a run whose gate skipped hunks the model never read.
      const { octokit } = mockOctokit({ c3: [checkRun({ external_id: marker })] });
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
  it('lists files the way GitHub does, with patches from the first hunk', () => {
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
      'diff --git "a/odd\\tname.ts" "b/odd\\tname.ts"',
      '--- "a/odd\\tname.ts"',
      '+++ "b/odd\\tname.ts"',
      '@@ -1 +1 @@',
      '-c',
      '+d',
      '',
    ].join('\n');

    expect(parseGitDiff(output)).toEqual([
      { filename: 'src/auth.ts', patch: AUTH_PATCH },
      { filename: 'new.ts', patch: '@@ -1 +1 @@\n-a\n+b' },
      { filename: 'gone.ts', patch: '@@ -1 +0,0 @@\n-x' },
    ]);
  });
});

describe('createReviewHistory diffAt with git', () => {
  // A real origin and a depth-1 checkout of the PR head, like actions/checkout.
  let root: string;
  let checkout: string;
  const sha: Record<string, string> = {};

  function git(cwd: string, args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  }

  function commit(cwd: string, file: string, content: string, message: string): string {
    writeFileSync(join(cwd, file), content);
    git(cwd, ['add', '-A']);
    git(cwd, ['commit', '-q', '-m', message]);
    return git(cwd, ['rev-parse', 'HEAD']);
  }

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'warden-check-history-'));
    const src = join(root, 'src');
    git(root, ['init', '-q', '-b', 'main', src]);
    git(src, ['config', 'user.email', 'warden@example.com']);
    git(src, ['config', 'user.name', 'Warden Test']);
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`);
    sha['fork'] = commit(src, 'app.ts', `${lines.join('\n')}\n`, 'base');
    git(src, ['checkout', '-q', '-b', 'feature']);
    sha['before'] = commit(src, 'app.ts', `${lines.map((l, i) => (i === 2 ? 'changed 3' : l)).join('\n')}\n`, 'pr 1');
    git(src, ['checkout', '-q', 'main']);
    sha['base'] = commit(src, 'app.ts', `${lines.map((l, i) => (i === 17 ? 'main 18' : l)).join('\n')}\n`, 'main moves');
    git(src, ['checkout', '-q', 'feature']);
    sha['head'] = commit(src, 'extra.ts', 'export const extra = 1;\n', 'pr 2');

    const origin = join(root, 'origin.git');
    git(root, ['clone', '-q', '--bare', src, origin]);
    git(origin, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
    checkout = join(root, 'checkout');
    git(root, ['init', '-q', checkout]);
    git(checkout, ['remote', 'add', 'origin', `file://${origin}`]);
    git(checkout, ['fetch', '-q', '--depth=1', 'origin', sha['head'] ?? '']);
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('rebuilds the PR diff at an earlier head from a shallow checkout', async () => {
    const { octokit, compareCommitsWithBasehead } = mockOctokit({});
    const history = createReviewHistory(octokit as never, {
      ...options,
      headSha: sha['head'] ?? '',
      baseSha: sha['base'] ?? '',
      git: createGitRunner(checkout),
    });

    const before = await history.diffAt(sha['before'] ?? '');
    const head = await history.diffAt(sha['head'] ?? '');

    expect(before?.source).toBe('git');
    // The PR's own change only, not the base branch's later edit to line 18.
    expect(before?.files).toEqual([
      { filename: 'app.ts', patch: expect.stringContaining('+changed 3') },
    ]);
    expect(before?.files[0]?.patch).not.toContain('main 18');
    // A second head reuses the merge base fetched for the first.
    expect(head?.files.map((file) => file.filename)).toEqual(['app.ts', 'extra.ts']);
    expect(compareCommitsWithBasehead).not.toHaveBeenCalled();
  });
});
