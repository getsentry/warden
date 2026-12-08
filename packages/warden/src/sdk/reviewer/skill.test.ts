import { afterEach, describe, it, expect, vi } from 'vitest';
import type { SkillDefinition } from '../../config/schema.js';
import type { HunkWithContext } from '../../diff/index.js';
import type { EventContext, FileChange } from '../../types/index.js';
import type { SkillRunnerOptions } from '../types.js';
import { reviewSkill } from './skill.js';

const analyzeHunkMock = vi.hoisted(() => vi.fn());
vi.mock('../analyze.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  analyzeHunk: analyzeHunkMock,
}));

afterEach(() => vi.clearAllMocks());

function makeContext(
  files: {
    filename: string;
    patch?: string;
    status?: FileChange['status'];
    additions?: number;
    deletions?: number;
  }[]
): EventContext {
  return {
    eventType: 'pull_request',
    action: 'opened',
    repository: { owner: 'test', name: 'test', fullName: 'test/test', defaultBranch: 'main' },
    repoPath: '/tmp/test',
    pullRequest: {
      number: 1,
      title: 'test',
      body: '',
      author: 'test',
      baseBranch: 'main',
      headBranch: 'test-branch',
      headSha: 'abc123',
      baseSha: 'def456',
      files: files.map((f) => ({
        filename: f.filename,
        status: f.status ?? 'added',
        additions: f.additions ?? 0,
        deletions: f.deletions ?? 0,
        patch: f.patch,
        slices: 1,
      })),
    },
  };
}

/** Review with a skill and report which files and hunk starts reached its agent. */
async function reviewed(skill: SkillDefinition, context: EventContext, options: SkillRunnerOptions = {}) {
  analyzeHunkMock.mockClear();
  analyzeHunkMock.mockResolvedValue({ findings: [], usage: { inputTokens: 1, outputTokens: 1, costUSD: 0 }, failed: false, extractionFailed: false });
  const { report } = await reviewSkill(skill, context, { ...options, postProcessFindings: false });
  const hunks = analyzeHunkMock.mock.calls.map((call) => call[1] as HunkWithContext);
  return { report, files: [...new Set(hunks.map((hunk) => hunk.filename))], hunks: hunks.map((hunk) => hunk.hunk.newStart) };
}

describe('reviewSkill', () => {
  const files = [
    { filename: 'package.json', patch: '@@ -0,0 +1,3 @@\n+{\n+  "scripts": { "postinstall": "node x.js" }\n+}' },
    { filename: 'src/sum.ts', patch: '@@ -0,0 +1,1 @@\n+export const sum = (a: number, b: number) => a + b;' },
  ];
  const skill = { name: 'integrity-review', description: '', prompt: '', rootDir: '/pkg/src/builtin-skills/integrity-review' };

  it('applies the integrity-review gate to the built-in skill', async () => {
    const result = await reviewed(skill, makeContext(files));

    expect(result.files).toEqual(['package.json']);
    expect(result.report.hunkGate).toEqual({ skippedHunks: 1, pushScoped: false });
  });

  it('reads lockfiles the default scan policy ignores for the built-in skill', async () => {
    const lockfile = {
      filename: 'package-lock.json',
      patch: '@@ -10,2 +10,2 @@\n-      "resolved": "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz",\n-      "integrity": "sha512-old",\n+      "resolved": "https://pkgs.example.net/left-pad/-/left-pad-1.3.0.tgz",\n+      "integrity": "sha512-new",',
      additions: 2,
      deletions: 2,
    };
    const context = makeContext([lockfile]);

    expect((await reviewed(skill, context, { scan: { maxChangedLines: 1 } })).files).toEqual(['package-lock.json']);
    expect((await reviewed(skill, context, { ignore: { paths: ['package-lock.json'] } })).files).toEqual([]);
    expect((await reviewed({ ...skill, name: 'code-review', rootDir: '/pkg/src/builtin-skills/code-review' }, context)).files).toEqual([]);
  });

  it('keeps lockfiles out of the file-count budget', async () => {
    const lockfile = {
      filename: 'package-lock.json',
      patch: '@@ -10,1 +10,1 @@\n-      "resolved": "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz",\n+      "resolved": "https://pkgs.example.net/left-pad/-/left-pad-1.3.0.tgz",',
      additions: 1,
      deletions: 1,
    };
    const result = await reviewed(skill, makeContext([lockfile, ...files]), { scan: { maxFiles: 1 } });

    expect(result.files).toEqual(['package-lock.json', 'package.json']);
  });

  it('leaves other skills untouched', async () => {
    const result = await reviewed({ ...skill, name: 'code-review', rootDir: '/pkg/src/builtin-skills/code-review' }, makeContext(files));

    expect(result.files).toEqual(['package.json', 'src/sum.ts']);
    expect(result.report.hunkGate).toBeUndefined();
  });
});
