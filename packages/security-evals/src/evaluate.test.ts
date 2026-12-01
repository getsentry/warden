import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Warden from '@sentry/warden';
import { runSkill, type SkillReport } from '@sentry/warden';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildFileEventContext } from '../../warden/src/cli/context.js';
import { resolveSuiteOptions } from './options.js';
import { scoreEntry } from './score.js';
import { evaluateEntry, loadSkills } from './evaluate.js';
import { testEntry } from './testing.js';

vi.mock('@sentry/warden', async (importOriginal) => ({
  ...await importOriginal<typeof Warden>(),
  runSkill: vi.fn(),
}));
vi.mock('../../warden/src/cli/context.js', () => ({ buildFileEventContext: vi.fn() }));
vi.mock('./score.js', () => ({ scoreEntry: vi.fn() }));

function writeSkill(root: string, dir: string, name: string): void {
  mkdirSync(join(root, 'skills', dir), { recursive: true });
  writeFileSync(
    join(root, 'skills', dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: Finds ${name} bugs.\n---\n\nLook for ${name} bugs.\n`,
  );
}

describe('loadSkills', () => {
  let worktree: string;

  beforeEach(() => {
    worktree = mkdtempSync(join(tmpdir(), 'warden-skills-'));
  });

  afterEach(() => {
    rmSync(worktree, { recursive: true, force: true });
  });

  it('loads builtin security-review and wrdn skills from the skills worktree', async () => {
    writeSkill(worktree, 'wrdn-authz', 'wrdn-authz');

    const skills = await loadSkills(['security-review', 'wrdn-authz'], worktree);

    expect([...skills.keys()]).toEqual(['security-review', 'wrdn-authz']);
    expect(skills.get('security-review')?.rootDir).toMatch(/builtin-skills\/security-review$/);
    expect(skills.get('wrdn-authz')?.rootDir).toBe(join(worktree, 'skills', 'wrdn-authz'));
  });

  it('needs no skills checkout for security-review alone', async () => {
    const skills = await loadSkills(['security-review'], undefined);
    expect([...skills.keys()]).toEqual(['security-review']);
  });

  it('fails once with the skill and path when a wrdn skill cannot load', async () => {
    await expect(loadSkills(['wrdn-authz'], undefined)).rejects.toThrow('wrdn-authz needs a getsentry/warden-skills checkout');
    await expect(loadSkills(['wrdn-pii'], worktree)).rejects.toThrow(
      `Could not load wrdn-pii from ${join(worktree, 'skills', 'wrdn-pii')}`,
    );
  });

  it('refuses a directory whose skill has another name', async () => {
    writeSkill(worktree, 'wrdn-pii', 'wrdn-other');
    await expect(loadSkills(['wrdn-pii'], worktree)).rejects.toThrow('loaded wrdn-other');
  });
});

describe('evaluateEntry', () => {
  const usage = { inputTokens: 100, outputTokens: 10, costUSD: 0.5 };
  const finding = { title: 'IDOR', description: 'd', location: { path: 'a.py', startLine: 3 } };

  function evaluate(kind: 'bug' | 'clean' = 'bug') {
    return evaluateEntry({
      entry: testEntry('on-a', { kind, targets: ['a.py'] }),
      worktree: '/worktree',
      skillName: 'wrdn-authz',
      skill: { name: 'wrdn-authz' } as never,
      options: resolveSuiteOptions({}),
      apiKey: 'key',
    });
  }

  beforeEach(() => {
    vi.mocked(buildFileEventContext).mockResolvedValue({ pullRequest: { files: [{ filename: 'a.py' }] } } as never);
    vi.mocked(runSkill).mockResolvedValue({ findings: [finding], usage } as unknown as SkillReport);
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  it('passes a bug entry the skill caught, with skill and judge spend', async () => {
    vi.mocked(scoreEntry).mockResolvedValue({ hit: true, reasoning: 'same bug', usage: { inputTokens: 5, outputTokens: 1, costUSD: 0.01 } });
    expect(await evaluate()).toMatchObject({
      skill: 'wrdn-authz',
      passed: true,
      caught: true,
      reasoning: 'same bug',
      findings: [{ path: 'a.py', line: 3, title: 'IDOR' }],
      usage: { inputTokens: 105, costUSD: 0.51 },
    });
  });

  it('fails a bug entry it missed and a clean entry it flagged', async () => {
    vi.mocked(scoreEntry).mockResolvedValueOnce({ hit: false, reasoning: 'different bug' });
    vi.mocked(scoreEntry).mockResolvedValueOnce({ hit: true, reasoning: 'flagged the fix' });
    expect(await evaluate('bug')).toMatchObject({ passed: false, caught: false });
    expect(await evaluate('clean')).toMatchObject({ passed: false, caught: true });
  });

  it('throws when the skill errors or a target chunk fails, so it is not read as a miss', async () => {
    vi.mocked(runSkill).mockResolvedValueOnce({ findings: [], usage, error: { message: 'provider 429' } } as unknown as SkillReport);
    await expect(evaluate()).rejects.toThrow('wrdn-authz failed on on-a: provider 429');
    vi.mocked(runSkill).mockResolvedValueOnce({ findings: [], usage, hunkFailures: [{ filename: 'a.py' }] } as unknown as SkillReport);
    await expect(evaluate()).rejects.toThrow('failed to analyze a.py');
    expect(scoreEntry).not.toHaveBeenCalled();
  });

  it('refuses a worktree that is missing a target', async () => {
    vi.mocked(buildFileEventContext).mockResolvedValue({ pullRequest: { files: [] } } as never);
    await expect(evaluate()).rejects.toThrow('missing targets: a.py');
  });
});
