import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { defineWardenPlugin, type ReviewFile, type WardenToolkit } from '@sentry/warden-plugin-api';
import type { EventContext, FileChange } from '../../types/index.js';
import type { HunkWithContext } from '../../diff/index.js';
import type { HunkAnalysisResult } from '../types.js';
import { clearFileCache } from '../../diff/index.js';
import { incompleteReason } from '../../action/incremental.js';
import type { Runtime } from '../runtimes/index.js';
import { reviewWith, runReviewer } from './run.js';

const analyzeHunkMock = vi.hoisted(() => vi.fn());
const runtimeMock = vi.hoisted(() => ({ runSkill: vi.fn(), runAuxiliary: vi.fn(), runSynthesis: vi.fn() }));

vi.mock('../analyze.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  analyzeHunk: analyzeHunkMock,
}));
vi.mock('../runtimes/index.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getRuntime: () => runtimeMock as unknown as Runtime,
}));

const usage = (costUSD: number) => ({ inputTokens: 10, outputTokens: 5, costUSD });

let repo: string;
let context: EventContext;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf-8' });
}

function write(files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  }
}

const filler = (count: number) => Array.from({ length: count }, (_, i) => `export const f${i} = ${i};`).join('\n');

beforeAll(() => {
  repo = mkdtempSync(join(tmpdir(), 'warden-reviewer-'));
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  write({
    'src/app.ts': `// old note\nexport const limit = 1;\n${filler(20)}\nexport const floor = 1;\n`,
    'src/other.ts': 'export const other = 1;\n',
    'src/many.ts': Array.from({ length: 201 }, (_, i) => `export const n${i} = 'needle';`).join('\n'),
  });
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  const baseSha = git('rev-parse', 'HEAD').trim();
  write({
    'src/app.ts': `// new note\nexport const limit = 1;\n${filler(20)}\nexport const floor = 2;\n`,
    'src/other.ts': 'export const other = 2;\n',
    'pnpm-lock.yaml': 'lockfileVersion: 9\n',
  });
  git('add', '.');
  git('commit', '-q', '-m', 'head');
  const headSha = git('rev-parse', 'HEAD').trim();

  const files: FileChange[] = ['src/app.ts', 'src/other.ts', 'pnpm-lock.yaml'].map((filename) => {
    const diff = git('diff', '-U3', baseSha, headSha, '--', filename);
    return {
      filename,
      status: filename === 'pnpm-lock.yaml' ? 'added' : 'modified',
      additions: 1,
      deletions: 1,
      patch: diff.slice(diff.indexOf('@@')),
    };
  });
  context = {
    eventType: 'pull_request',
    action: 'opened',
    repository: { owner: 'getsentry', name: 'warden', fullName: 'getsentry/warden', defaultBranch: 'main' },
    repoPath: repo,
    pullRequest: {
      number: 7,
      title: 'Change limits',
      body: 'Body',
      author: 'dev',
      baseBranch: 'main',
      headBranch: 'feature',
      headSha,
      baseSha,
      files,
    },
  };
});

afterAll(() => rmSync(repo, { recursive: true, force: true }));
afterEach(() => {
  vi.clearAllMocks();
  clearFileCache();
});

function hunkResult(overrides: Partial<HunkAnalysisResult> = {}): HunkAnalysisResult {
  return { findings: [], usage: usage(0.5), failed: false, extractionFailed: false, ...overrides };
}

describe('runReviewer', () => {
  it('hands the reviewer the filtered pull request', async () => {
    const seen: { files: string[]; app?: ReviewFile } = { files: [] };
    const plugin = defineWardenPlugin({
      name: 'probe',
      async review(pr) {
        seen.files = pr.files.map((file) => file.path);
        seen.app = pr.files.find((file) => file.path === 'src/app.ts');
        expect(pr.title).toBe('Change limits');
        expect(pr.base.ref).toBe('main');
        return { findings: [] };
      },
    });

    const report = await runReviewer(plugin, context, { skipHunks: new Map([['src/app.ts', new Set([1])]]) });

    expect(seen.files).toEqual(['src/app.ts', 'src/other.ts']);
    expect(seen.app?.hunks.map((hunk) => hunk.commentOnly)).toEqual([true, false]);
    expect(seen.app?.hunks.map((hunk) => hunk.reviewedBefore)).toEqual([false, true]);
    expect(await seen.app?.before()).toContain('// old note');
    expect(await seen.app?.after()).toContain('// new note');
    expect(report.skill).toBe('probe');
    expect(report.skippedFiles).toEqual([{ filename: 'pnpm-lock.yaml', reason: 'ignored:builtin' }]);
    expect(report.plugin).toEqual({ name: 'probe', droppedFindings: 0, uncoveredHunks: 0 });
  });

  it('runs the default loop: select, chunk, reviewChunk, then verify', async () => {
    const reviewed: HunkWithContext[] = [];
    analyzeHunkMock.mockImplementation(async (_skill, hunk: HunkWithContext) => {
      reviewed.push(hunk);
      return hunkResult({
        findings: [{ id: 'a', severity: 'high', title: 'Bug', description: 'd', location: { path: 'src/app.ts', startLine: 24 } }],
      });
    });
    const plugin = defineWardenPlugin({
      name: 'security',
      skill: 'security-review',
      select(hunk) {
        return !hunk.commentOnly && !hunk.reviewedBefore;
      },
    });

    const report = await runReviewer(plugin, context, {
      skipHunks: new Map([['src/other.ts', new Set([0])]]),
      verifyFindings: false,
    });

    expect(reviewed.map((hunk) => [hunk.filename, hunk.hunk.newStart])).toEqual([['src/app.ts', 20]]);
    expect(analyzeHunkMock.mock.calls[0]![0].name).toBe('security-review');
    expect(report.findings.map((f) => f.title)).toEqual(['Bug']);
    expect(report.usage?.costUSD).toBe(0.5);
    expect(report.files?.map((file) => file.filename)).toEqual(['src/app.ts', 'src/other.ts']);
  });

  it('records failed chunks and fails the run when every chunk fails', async () => {
    analyzeHunkMock
      .mockResolvedValueOnce(hunkResult({ failed: true, failureCode: 'provider_unavailable', failureMessage: 'down' }))
      .mockResolvedValueOnce(hunkResult({ findings: [{ id: 'b', severity: 'low', title: 'Nit', description: 'd', location: { path: 'src/other.ts', startLine: 1 } }] }));
    const plugin = defineWardenPlugin({ name: 'two', skill: 'security-review' });

    const report = await runReviewer(plugin, context, { verifyFindings: false });

    expect(report.failedHunks).toBe(1);
    expect(report.hunkFailures?.[0]).toMatchObject({ type: 'analysis', code: 'provider_unavailable' });
    expect(incompleteReason(report)).toBe('1 hunk failed to analyze');

    analyzeHunkMock.mockResolvedValue(hunkResult({ failed: true, failureCode: 'provider_unavailable', failureMessage: 'down' }));
    const outcome = await reviewWith(plugin, context, { verifyFindings: false });
    expect(outcome.failure?.chunks).toBe(2);
    await expect(runReviewer(plugin, context, { verifyFindings: false })).rejects.toThrow('Provider unavailable: all 2 chunks failed');
  });

  it('lets a custom review call the same hooks', async () => {
    const seen: string[] = [];
    const plugin = defineWardenPlugin({
      name: 'custom',
      select(hunk) {
        return !hunk.commentOnly;
      },
      async reviewChunk(chunk) {
        seen.push(`${chunk.path}:${chunk.newStart}`);
        return [{ severity: 'low', title: `Looked at ${chunk.path}`, description: 'd', location: { path: chunk.path, startLine: chunk.newStart } }];
      },
      async review(pr, warden) {
        const findings = [];
        for (const file of pr.files) {
          const hunks = file.hunks.filter((hunk) => this.select(hunk, file));
          for (const chunk of await this.chunk(file, hunks, warden)) {
            findings.push(...(await this.reviewChunk(chunk, warden)));
          }
        }
        return { findings };
      },
    });

    const report = await runReviewer(plugin, context);

    expect(seen).toEqual(['src/app.ts:20', 'src/other.ts:1']);
    expect(report.findings).toHaveLength(2);
    expect(analyzeHunkMock).not.toHaveBeenCalled();
  });

  it('asks for a skill when the default reviewChunk has none', async () => {
    const plugin = defineWardenPlugin({ name: 'empty' });
    await expect(runReviewer(plugin, context)).rejects.toThrow('needs a skill, or its own reviewChunk or review');
  });

  it('drops findings outside the reviewed files and fills in ids', async () => {
    const plugin = defineWardenPlugin({
      name: 'rules',
      async review() {
        return {
          findings: [
            { severity: 'low', title: 'Kept', description: 'd', location: { path: 'src/other.ts', startLine: 1 } },
            { severity: 'low', title: 'Elsewhere', description: 'd', location: { path: 'README.md', startLine: 1 } },
            { severity: 'low', title: 'Ignored file', description: 'd', location: { path: 'pnpm-lock.yaml', startLine: 1 } },
          ],
        };
      },
    });

    const report = await runReviewer(plugin, context);

    expect(report.findings.map((f) => f.title)).toEqual(['Kept']);
    expect(report.findings[0]?.id).toMatch(/\S+/);
    expect(report.plugin?.droppedFindings).toBe(2);
  });

  it('fails the run when the reviewer returns a malformed finding', async () => {
    const plugin = defineWardenPlugin({
      name: 'broken',
      async review() {
        return { findings: [{ severity: 'urgent', title: 'x', description: 'y' } as never] };
      },
    });

    await expect(runReviewer(plugin, context)).rejects.toThrow('returned an invalid finding at index 0');
  });

  it('counts hunks left out of covered so the run is not recorded', async () => {
    const plugin = defineWardenPlugin({
      name: 'partial',
      async review(pr) {
        return { findings: [], covered: pr.files.filter((file) => file.path === 'src/other.ts') };
      },
    });

    const report = await runReviewer(plugin, context);

    expect(report.plugin?.uncoveredHunks).toBe(2);
    expect(incompleteReason(report)).toBe('the reviewer left 2 hunks out of covered');
  });

  it('checks options against the plugin schema', async () => {
    let options: unknown;
    const schema = {
      parse(input: unknown) {
        const value = input as { quickCheck?: unknown };
        if (value.quickCheck !== undefined && typeof value.quickCheck !== 'boolean') throw new Error('quickCheck: expected boolean');
        return { quickCheck: value.quickCheck ?? false };
      },
    };
    const plugin = defineWardenPlugin({
      name: 'opts',
      options: schema,
      async review(_pr, warden) {
        options = warden.options;
        return { findings: [] };
      },
    });

    await runReviewer(plugin, context, { pluginOptions: { quickCheck: true } });
    expect(options).toEqual({ quickCheck: true });
    await expect(runReviewer(plugin, context, { pluginOptions: { quickCheck: 'yes' } }))
      .rejects.toThrow('Invalid options for Warden plugin "opts": quickCheck: expected boolean');
    const noOptions = defineWardenPlugin({ name: 'plain', async review() { return { findings: [] }; } });
    await expect(runReviewer(noOptions, context, { pluginOptions: { a: 1 } })).rejects.toThrow('takes no options');
  });

  it('reads and searches the repo within the ignore rules', async () => {
    let warden: WardenToolkit<unknown> | undefined;
    let app: ReviewFile | undefined;
    const plugin = defineWardenPlugin({
      name: 'reader',
      async review(pr, toolkit) {
        warden = toolkit as WardenToolkit<unknown>;
        app = pr.files[0];
        return { findings: [] };
      },
    });

    await runReviewer(plugin, context, { ignore: { paths: ['src/other.ts'] }, filters: { ignorePaths: ['**/*.yaml'] } });

    const read = await warden!.readFile('src/app.ts');
    expect(read.ok && read.text).toContain('export const floor = 2;');
    expect(await warden!.readFile('src/other.ts')).toEqual({ ok: false, reason: 'ignored' });
    expect(await warden!.readFile('pnpm-lock.yaml')).toEqual({ ok: false, reason: 'ignored' });
    expect(await warden!.readFile('src/missing.ts')).toEqual({ ok: false, reason: 'not_found' });
    expect(await warden!.readFile('../etc/passwd')).toEqual({ ok: false, reason: 'outside_repo' });
    expect(await warden!.readFile('src/../../etc/passwd')).toEqual({ ok: false, reason: 'outside_repo' });
    expect(await warden!.search('floor')).toEqual({
      matches: [{ path: 'src/app.ts', line: 23, text: 'export const floor = 2;' }],
      truncated: false,
    });
    expect(await warden!.search('other')).toEqual({ matches: [], truncated: false });
    const many = await warden!.search('needle');
    expect(many.matches).toHaveLength(200);
    expect(many.truncated).toBe(true);
    await expect(warden!.search('')).rejects.toThrow('text must not be empty');
    expect(warden!.chunk(app!).map((chunk) => [chunk.newStart, chunk.newCount])).toEqual([[1, 23]]);
    expect(() => warden!.chunk({ ...app!, hunks: [{ ...app!.hunks[0]! }] })).toThrow('hunks must come from pr.files');
  });

  it('routes ask and runAgent through the configured models and records cost', async () => {
    runtimeMock.runAuxiliary.mockResolvedValue({ success: true, data: { answer: 'no' }, usage: usage(0.01) });
    runtimeMock.runSkill.mockResolvedValue({
      result: { status: 'success', text: 'looked', errors: [], usage: usage(0.2), responseModel: 'm-agent' },
    });
    const plugin = defineWardenPlugin({
      name: 'asker',
      async review(_pr, warden) {
        expect(warden.models.agent.model).toBe('m-agent');
        expect(warden.settings).toEqual({ failOn: 'high', verification: { enabled: false } });
        expect(await warden.ask('Could this matter?')).toBe('no');
        expect(await warden.runAgent('Look around', { system: 'Be brief.' })).toBe('looked');
        warden.log('checked', { files: 2 });
        return { findings: [] };
      },
    });
    const lines: string[] = [];

    const report = await runReviewer(plugin, context, {
      model: 'm-agent',
      auxiliaryModel: 'm-aux',
      verifyFindings: false,
      settings: { failOn: 'high' },
      onLog: (line) => lines.push(line),
    });

    expect(runtimeMock.runAuxiliary.mock.calls[0]?.[0]).toMatchObject({ task: 'reviewer_ask', agentName: 'asker', model: 'm-aux' });
    expect(runtimeMock.runSkill.mock.calls[0]?.[0]).toMatchObject({ skillName: 'asker:agent', options: { model: 'm-agent' } });
    expect(runtimeMock.runSkill.mock.calls[0]?.[0].systemPrompt).toContain('Be brief.');
    expect(report.usage?.costUSD).toBe(0.2);
    expect(report.auxiliaryUsage?.['ask']?.costUSD).toBe(0.01);
    expect(report.model).toBe('m-agent');
    expect(lines).toEqual(['checked { files: 2 }']);
  });

  it('rebuilds the old file from the diff, including for a rename', async () => {
    write({ 'src/renamed.ts': "export const keep = 1;\nexport const value = 'new';\n" });
    const files: FileChange[] = [
      {
        filename: 'src/renamed.ts',
        status: 'renamed',
        additions: 1,
        deletions: 1,
        patch: "@@ -1,2 +1,2 @@\n export const keep = 1;\n-export const value = 'old';\n+export const value = 'new';\n",
      },
      {
        filename: 'src/other.ts',
        status: 'modified',
        additions: 1,
        deletions: 1,
        patch: '@@ -1 +1 @@\n-export const other = 0;\n+export const other = 3;\n',
      },
    ];
    let before: (string | undefined)[] = [];
    const errors: string[] = [];
    const plugin = defineWardenPlugin({
      name: 'history',
      async review(pr) {
        before = [await pr.files[0]!.before()];
        await pr.files[1]!.before().catch((error: Error) => errors.push(error.message));
        return { findings: [] };
      },
    });

    try {
      await runReviewer(plugin, { ...context, pullRequest: { ...context.pullRequest!, files } });
    } finally {
      rmSync(join(repo, 'src/renamed.ts'));
    }

    expect(before).toEqual(["export const keep = 1;\nexport const value = 'old';\n"]);
    expect(errors).toEqual(['file.before(): src/other.ts does not match its diff, so Warden cannot rebuild the old version']);
  });

  it('reports agent failures with their real cause and trips the stop switch', async () => {
    const circuitBreaker = { reason: undefined, recordSuccess: vi.fn(), recordFailure: vi.fn() };
    const failure = (status: string) => ({ result: { status, text: '', errors: ['boom'], usage: usage(0) } });
    runtimeMock.runSkill.mockResolvedValueOnce(failure('aborted')).mockResolvedValueOnce(failure('provider_error'));
    const codes: string[] = [];
    const plugin = defineWardenPlugin({
      name: 'agent',
      async review(_pr, warden) {
        for (let i = 0; i < 2; i++) {
          await warden.runAgent('Look').catch((error: { code: string }) => codes.push(error.code));
        }
        return { findings: [] };
      },
    });

    await runReviewer(plugin, context, { retry: { maxRetries: 0, initialDelayMs: 0, backoffMultiplier: 1, maxDelayMs: 0 }, circuitBreaker: circuitBreaker as never });

    expect(codes).toEqual(['aborted', 'provider_unavailable']);
    expect(circuitBreaker.recordFailure).toHaveBeenCalledTimes(1);
    expect(circuitBreaker.recordFailure).toHaveBeenCalledWith('provider_unavailable', expect.stringContaining('boom'));
  });

  it('does not call the reviewer when no file is left to review', async () => {
    const review = vi.fn();
    const plugin = defineWardenPlugin({ name: 'idle', review });

    const report = await runReviewer(plugin, context, { ignore: { paths: ['src/**'] } });

    expect(review).not.toHaveBeenCalled();
    expect(report.summary).toBe('No code changes to analyze');
  });
});
