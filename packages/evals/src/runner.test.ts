import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runLocalSkill } from '@sentry/warden';
import type * as WardenPublic from '@sentry/warden';
import { describe, expect, it, vi } from 'vitest';
import { runEvalSkill, setupEvalRepo } from './runner.js';
import type { EvalMeta } from './types.js';

vi.mock('@sentry/warden', async (importOriginal) => ({
  ...(await importOriginal<typeof WardenPublic>()),
  runLocalSkill: vi.fn(),
}));

const evalsDir = join(import.meta.dirname, '..');
const repoRoot = join(import.meta.dirname, '..', '..', '..');

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

describe('setupEvalRepo', () => {
  it('keeps skill files out of the eval diff', () => {
    const meta: EvalMeta = {
      name: 'sentry-preprod-size-analysis-base-artifact-access',
      category: 'security-review',
      skillName: 'security-review',
      given: 'public size-analysis endpoint accepts a baseArtifactId',
      skillPath: join(repoRoot, 'packages', 'warden', 'src', 'builtin-skills', 'security-review', 'SKILL.md'),
      filePaths: [
        join(
          evalsDir,
          'fixtures',
          'sentry-preprod-size-analysis-base-artifact-access',
          'organization_preprod_size_analysis.py'
        ),
      ],
      model: 'anthropic/claude-sonnet-4-6',
      runtime: 'pi',
      should_find: [{ finding: 'baseArtifactId bypass', required: true }],
      should_not_find: [],
    };

    const logs: string[] = [];
    const repoDir = setupEvalRepo(meta, (message) => {
      logs.push(message);
    });
    try {
      const changedFiles = git(repoDir, ['diff', '--name-only', 'main...eval'])
        .trim()
        .split('\n')
        .filter(Boolean);

      expect(changedFiles).toEqual(['sentry-preprod-size-analysis-base-artifact-access/organization_preprod_size_analysis.py']);
      expect(existsSync(join(repoDir, '.warden', 'skills', 'security-review', 'SKILL.md'))).toBe(true);
      expect(git(repoDir, ['config', '--get', 'commit.gpgsign']).trim()).toBe('false');
      // Warden sees the repo path and the commit subject, so neither names the case.
      expect(repoDir).not.toContain(meta.name);
      expect(git(repoDir, ['log', '-1', '--format=%s', 'eval'])).not.toContain(meta.name);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('preserves nested fixture paths from evals/fixtures', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'warden-eval-runner-'));
    const fixturePath = join(
      tempRoot,
      'evals',
      'fixtures',
      'source-context',
      'github',
      'getsentry',
      'sentry',
      'src',
      'sentry',
      'api',
      'endpoint.py',
    );
    const licensePath = join(
      tempRoot,
      'evals',
      'fixtures',
      'source-context',
      'github',
      'getsentry',
      'sentry',
      'LICENSE',
    );
    mkdirSync(dirname(fixturePath), { recursive: true });
    writeFileSync(fixturePath, 'def endpoint():\n    pass\n');
    writeFileSync(licensePath, 'source license\n');

    const meta: EvalMeta = {
      name: 'source-context',
      category: 'security-review',
      skillName: 'security-review',
      given: 'fixture source path carries repository context',
      skillPath: join(repoRoot, 'packages', 'warden', 'src', 'builtin-skills', 'security-review', 'SKILL.md'),
      filePaths: [fixturePath],
      supportingFilePaths: [licensePath],
      model: 'anthropic/claude-sonnet-4-6',
      runtime: 'pi',
      should_find: [{ finding: 'source path context', required: true }],
      should_not_find: [],
    };

    let repoDir: string | undefined;
    const logs: string[] = [];
    try {
      repoDir = setupEvalRepo(meta, (message) => {
        logs.push(message);
      });
      const changedFiles = git(repoDir, ['diff', '--name-only', 'main...eval'])
        .trim()
        .split('\n')
        .filter(Boolean);

      expect(changedFiles).toEqual(['source-context/src/sentry/api/endpoint.py']);
      expect(git(repoDir, ['config', '--get', 'remote.origin.url']).trim())
        .toBe('https://github.com/getsentry/sentry.git');
      expect(existsSync(join(repoDir, 'source-context', 'src', 'sentry', 'api', 'endpoint.py')))
        .toBe(true);
      expect(git(repoDir, ['cat-file', '-e', 'main:source-context/LICENSE']))
        .toBe('');
    } finally {
      if (repoDir) {
        rmSync(repoDir, { recursive: true, force: true });
      }
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

describe('setupEvalRepo with checkout', () => {
  it('scans only the scenario files inside a worktree of the pinned commit', () => {
    // A local repo in the clone cache stands in for a GitHub clone; its ref is present, so nothing is fetched.
    const repository = `warden-eval-test/${randomUUID()}`;
    const clone = join(evalsDir, '.cache', 'repos', ...repository.split('/'));
    mkdirSync(join(clone, 'src'), { recursive: true });
    git(clone, ['init', '--quiet', '--initial-branch=main']);
    writeFileSync(join(clone, 'src', 'endpoint.py'), 'def get(request):\n    return load(request.GET["id"])\n');
    writeFileSync(join(clone, 'src', 'permissions.py'), 'def can_read(user):\n    return True\n');
    git(clone, ['add', '.']);
    git(clone, ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'init']);
    const ref = git(clone, ['rev-parse', 'HEAD']).trim();

    const meta: EvalMeta = {
      name: 'checkout-case',
      category: 'security-corpus',
      skillName: 'security-review',
      given: 'endpoint loads any id',
      skillPath: join(repoRoot, 'packages', 'warden', 'src', 'builtin-skills', 'security-review', 'SKILL.md'),
      filePaths: ['src/endpoint.py'],
      checkout: { repository, ref },
      model: 'anthropic/claude-sonnet-4-6',
      runtime: 'pi',
      should_find: [{ finding: 'IDOR', required: true }],
      should_not_find: [],
    };

    const logs: string[] = [];
    const repoDir = setupEvalRepo(meta, (message) => logs.push(message));
    try {
      const changedFiles = git(repoDir, ['diff', '--name-only', 'HEAD~1', 'HEAD']).trim().split('\n');
      expect(changedFiles).toEqual(['src/endpoint.py']);
      // The rest of the repository is there for the agent to read.
      expect(existsSync(join(repoDir, 'src', 'permissions.py'))).toBe(true);
      expect(existsSync(join(repoDir, '.warden', 'skills', 'security-review', 'SKILL.md'))).toBe(true);
      expect(git(repoDir, ['rev-parse', 'HEAD~2']).trim()).toBe(ref);
      expect(repoDir).not.toContain(meta.name);
      expect(git(repoDir, ['log', '-1', '--format=%s']).trim()).toBe('Add src/endpoint.py');
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
      rmSync(join(evalsDir, '.cache', 'repos', 'warden-eval-test'), { recursive: true, force: true });
    }
  });
});

describe('runEvalSkill', () => {
  it('sends auxiliary and synthesis calls to the configured auxiliary model', async () => {
    vi.mocked(runLocalSkill).mockResolvedValue({
      context: { pullRequest: { files: [] } },
      skill: { name: 'security-review' },
      report: { skill: 'security-review', summary: 'clean', findings: [] },
    } as unknown as Awaited<ReturnType<typeof runLocalSkill>>);
    const meta: EvalMeta = {
      name: 'sentry-preprod-size-analysis-base-artifact-access',
      category: 'security-review',
      skillName: 'security-review',
      given: 'public size-analysis endpoint accepts a baseArtifactId',
      skillPath: join(repoRoot, 'packages', 'warden', 'src', 'builtin-skills', 'security-review', 'SKILL.md'),
      filePaths: [
        join(evalsDir, 'fixtures', 'sentry-preprod-size-analysis-base-artifact-access', 'organization_preprod_size_analysis.py'),
      ],
      model: 'anthropic/claude-sonnet-4-6',
      runtime: 'pi',
      should_find: [],
      should_not_find: [],
    };

    await runEvalSkill(meta, {
      apiKey: '',
      model: 'openrouter/anthropic/claude-sonnet-4.6',
      runtime: 'pi',
      auxiliaryModel: 'openrouter/anthropic/claude-sonnet-4.6',
    });

    expect(runLocalSkill).toHaveBeenCalledWith(expect.objectContaining({
      model: 'openrouter/anthropic/claude-sonnet-4.6',
      auxiliaryModel: 'openrouter/anthropic/claude-sonnet-4.6',
      synthesisModel: 'openrouter/anthropic/claude-sonnet-4.6',
    }));
  });
});
