import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { defineWardenPlugin, type WardenPlugin } from '@sentry/warden-plugin-api';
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
  }[],
  repoPath = '/tmp/test'
): EventContext {
  return {
    eventType: 'pull_request',
    action: 'opened',
    repository: { owner: 'test', name: 'test', fullName: 'test/test', defaultBranch: 'main' },
    repoPath,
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
        chunks: 1,
      })),
    },
  };
}

/** Review with a skill and report which files and hunk starts reached its agent. */
async function reviewed(skill: SkillDefinition, context: EventContext, options: SkillRunnerOptions = {}, plugins?: readonly WardenPlugin[]) {
  analyzeHunkMock.mockClear();
  analyzeHunkMock.mockResolvedValue({ findings: [], usage: { inputTokens: 1, outputTokens: 1, costUSD: 0 }, failed: false, extractionFailed: false });
  const { report } = await reviewSkill(skill, context, { ...options, plugins, postProcessFindings: false });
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

  it.each([
    ['its own skill', 'security-review', true],
    ['another skill', 'code-review', false],
  ])('applies a registered plugin\'s select hook to %s', async (_label, skillName, applies) => {
    const select = vi.fn(({ filename }: { filename: string }) => filename !== 'package.json');
    const plugin = defineWardenPlugin({ name: 'security', skills: ['security-review'], hooks: { select } });
    const result = await reviewed({ name: skillName, description: '', prompt: '' }, makeContext(files), {}, [plugin]);

    if (applies) {
      expect(result.files).toEqual(['src/sum.ts']);
      expect(result.report.pluginSelect).toEqual({ plugin: 'security', skippedHunks: 1 });
      expect(select).toHaveBeenCalledWith({
        filename: 'src/sum.ts',
        language: 'typescript',
        newStart: 1,
        lines: ['+export const sum = (a: number, b: number) => a + b;'],
        commentOnly: false,
      });
    } else {
      expect(result.files).toEqual(['package.json', 'src/sum.ts']);
      expect(result.report.pluginSelect).toBeUndefined();
      expect(select).not.toHaveBeenCalled();
    }
  });

  it('tells a plugin select hook which hunks change only comments', async () => {
    const repoPath = mkdtempSync(join(tmpdir(), 'warden-prepare-inert-'));
    try {
      const lines = Array.from({ length: 60 }, (_, i) => `export const v${i} = ${i};`);
      lines[2] = '// Reworded note.';
      lines[46] = 'export const v46 = 4600;';
      mkdirSync(join(repoPath, 'src'));
      writeFileSync(join(repoPath, 'src/values.ts'), `${lines.join('\n')}\n`);
      const patch = [
        '@@ -1,5 +1,5 @@',
        ' export const v0 = 0;',
        ' export const v1 = 1;',
        '-// Old note.',
        '+// Reworded note.',
        ' export const v3 = 3;',
        ' export const v4 = 4;',
        '@@ -44,7 +44,7 @@',
        ' export const v43 = 43;',
        ' export const v44 = 44;',
        ' export const v45 = 45;',
        '-export const v46 = 46;',
        '+export const v46 = 4600;',
        ' export const v47 = 47;',
        ' export const v48 = 48;',
        ' export const v49 = 49;',
      ].join('\n');
      const context = makeContext([{ filename: 'src/values.ts', status: 'modified', patch }], repoPath);
      const plugin = defineWardenPlugin({ name: 'code-review', skills: ['code-review'], hooks: { select: (hunk) => !hunk.commentOnly } });
      const hunkStarts = async (plugins: typeof plugin[]) =>
        (await reviewed({ name: 'code-review', description: '', prompt: '' }, context, {}, plugins)).hunks;

      expect(await hunkStarts([plugin])).toEqual([44]);
      expect(await hunkStarts([])).toEqual([1, 44]);
    } finally {
      rmSync(repoPath, { recursive: true, force: true });
    }
  });
});
