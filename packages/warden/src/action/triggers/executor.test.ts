import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Octokit } from '@octokit/rest';
import type { ErrorEvent } from '@sentry/core';
import {
  executeTrigger,
  type TriggerCheckCompleteOptions,
  type TriggerExecutorDeps,
} from './executor.js';
import type { ResolvedTrigger } from '../../config/loader.js';
import type { EventContext, Finding, SkillReport } from '../../types/index.js';
import type { RenderResult } from '../../output/types.js';
import type { FindingProcessingEvent } from '../../sdk/types.js';
import { initSentry, Sentry } from '../../sentry.js';

// Mock dependencies
vi.mock('../../skills/loader.js', async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  resolveSkillAsync: vi.fn(),
}));

vi.mock('../../cli/output/tasks.js', async (importOriginal) => {
  const actual: Record<string, unknown> = await importOriginal();
  return {
    ...actual,
    runSkillTask: vi.fn(),
  };
});

vi.mock('../../output/github-checks.js', () => ({
  createSkillCheck: vi.fn(),
  updateSkillCheck: vi.fn(),
  failSkillCheck: vi.fn(),
}));

vi.mock('../../output/renderer.js', () => ({
  renderSkillReport: vi.fn(),
}));

import { runSkillTask } from '../../cli/output/tasks.js';
import { createSkillCheck, updateSkillCheck, failSkillCheck } from '../../output/github-checks.js';
import { renderSkillReport } from '../../output/renderer.js';
import { resolveSkillAsync } from '../../skills/loader.js';
import { MAX_HASHED_FILE_BYTES } from '../../skills/resources.js';
import { InvalidPiModelSelectorError } from '../../sdk/runtimes/model-selectors.js';
import { SkillRunnerError } from '../../sdk/errors.js';
import { resetWardenOfflineForTests } from '../../sdk/offline.js';

const capturedEvents: ErrorEvent[] = [];

describe('executeTrigger', () => {
  beforeAll(() => {
    process.env['WARDEN_SENTRY_DSN'] = 'https://public@example.com/1';
    initSentry('action', {
      transport: () => ({
        send: async () => ({}),
        flush: async () => true,
      }),
      beforeSend: (event) => {
        capturedEvents.push(event);
        return event;
      },
    });
  });

  // Suppress console output during tests
  beforeEach(() => {
    vi.restoreAllMocks();
    capturedEvents.length = 0;
    resetWardenOfflineForTests();
    delete process.env['WARDEN_OFFLINE'];
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.clearAllMocks();
  });

  afterAll(async () => {
    delete process.env['WARDEN_SENTRY_DSN'];
    await Sentry.close(0);
  });

  const mockOctokit = {} as Octokit;

  const checkOptions = {
    owner: 'test-owner',
    repo: 'test-repo',
    headSha: 'abc123',
  };

  const createTestCheckReporter = () => ({
    async start(skillName: string) {
      const check = await createSkillCheck(mockOctokit, skillName, checkOptions);
      return {
        url: check.url,
        complete: (report: SkillReport, options: TriggerCheckCompleteOptions) =>
          updateSkillCheck(mockOctokit, check.checkRunId, report, {
            ...checkOptions,
            ...options,
          }),
        fail: (error: unknown) =>
          failSkillCheck(mockOctokit, check.checkRunId, error, checkOptions),
      };
    },
  });

  const mockContext: EventContext = {
    eventType: 'pull_request',
    action: 'opened',
    repository: { owner: 'test-owner', name: 'test-repo', fullName: 'test-owner/test-repo', defaultBranch: 'main' },
    pullRequest: {
      number: 1,
      title: 'Test PR',
      body: 'Test description',
      author: 'test-user',
      baseBranch: 'main',
      headBranch: 'feature',
      headSha: 'abc123',
      baseSha: 'base123',
      files: [],
    },
    repoPath: '/test/path',
  };

  const mockTrigger: ResolvedTrigger = {
    id: 'test-trigger-id',
    skillExecutionId: 'test-skill-execution-id',
    name: 'test-trigger',
    skill: 'test-skill',
    type: 'pull_request',
    actions: ['opened'],
    filters: {},
  };

  const mockDeps: TriggerExecutorDeps = {
    context: mockContext,
    anthropicApiKey: 'test-key',
    claudePath: '/test/claude',
    globalMaxFindings: 10,
    checks: createTestCheckReporter(),
  };

  const createReport = (findings: SkillReport['findings'] = []): SkillReport => ({
    skill: 'test-skill',
    summary: findings.length > 0 ? 'Found issues' : 'No issues found',
    findings,
    usage: { inputTokens: 100, outputTokens: 50, costUSD: 0.01 },
  });

  const createRenderResult = (): RenderResult => ({
    summaryComment: 'Summary',
    review: { event: 'COMMENT', body: 'Test review', comments: [] },
  });

  describe('incremental review', () => {
    const patch = '@@ -1,1 +1,2 @@\n context\n+added';
    const incrementalContext: EventContext = {
      ...mockContext,
      pullRequest: {
        ...mockContext.pullRequest!,
        files: [{ filename: 'src/a.ts', status: 'modified', additions: 1, deletions: 0, patch, chunks: 1, headBlob: 'a'.repeat(40) }],
      },
    };

    const incrementalTrigger: ResolvedTrigger = { ...mockTrigger, incremental: true, incrementalApp: 'sentry-warden' };

    beforeEach(() => {
      vi.mocked(resolveSkillAsync).mockResolvedValue({
        name: 'test-skill',
        description: 'Test skill',
        prompt: 'Review code',
      });
      vi.mocked(createSkillCheck).mockResolvedValue({ checkRunId: 123, url: 'https://github.com/check/123' });
      vi.mocked(updateSkillCheck).mockResolvedValue(undefined);
    });

    it('skips hunks the baseline reviewed and leaves baseline marking until after posting', async () => {
      vi.mocked(runSkillTask).mockImplementation(async (taskOptions) => {
        await taskOptions.resolveSkill();
        return { name: 'test-trigger', report: createReport() };
      });
      const { buildReviewedFileIndex } = await import('../incremental.js');
      const baselineFor = vi.fn(async (_externalId: string, _trustedApp: string) => ({
        baseline: { sha: 'prev123', reviewed: buildReviewedFileIndex([{ filename: 'src/a.ts', patch, headBlob: 'a'.repeat(40) }]) },
      }));

      const result = await executeTrigger(incrementalTrigger, {
        ...mockDeps,
        context: incrementalContext,
        incremental: { baselineFor },
      });

      expect(resolveSkillAsync).toHaveBeenCalledTimes(1);
      expect(baselineFor).toHaveBeenCalledWith(expect.stringMatching(/^warden-incremental:v1:/), 'sentry-warden');
      const runnerOptions = vi.mocked(runSkillTask).mock.calls[0]?.[0].runnerOptions;
      expect([...(runnerOptions?.skipHunks?.get('src/a.ts') ?? [])]).toEqual([0]);
      expect(result.report?.incremental).toEqual({
        externalId: baselineFor.mock.calls[0]?.[0],
        baselineSha: 'prev123',
        carriedRanges: [{ path: 'src/a.ts', startLine: 1, endLine: 2 }],
        complete: true,
      });
      expect(updateSkillCheck).toHaveBeenCalled();
      expect(vi.mocked(updateSkillCheck).mock.calls[0]?.[3]).not.toHaveProperty('externalId');
    });

    it('logs how many hunks the baseline carried, so a baseline that matches nothing is visible', async () => {
      vi.mocked(runSkillTask).mockResolvedValue({ name: 'test-trigger', report: createReport() });
      const { buildReviewedFileIndex } = await import('../incremental.js');
      const info = vi.spyOn(Sentry.logger, 'info');

      await executeTrigger(incrementalTrigger, {
        ...mockDeps,
        context: incrementalContext,
        incremental: {
          baselineFor: async () => ({
            baseline: { sha: 'prev123', reviewed: buildReviewedFileIndex([{ filename: 'src/other.ts', patch }]) },
          }),
        },
      });

      expect(info).toHaveBeenCalledWith('Incremental review', expect.objectContaining({
        'warden.trigger.name': incrementalTrigger.name,
        'warden.incremental.outcome': 'matched',
        'warden.incremental.baseline_sha': 'prev123',
        'warden.incremental.hunk_count': 1,
        'warden.incremental.carried_hunk_count': 0,
      }));
      info.mockRestore();
    });

    it.each([
      ['the PR was just marked ready for review', { action: 'ready_for_review' }, undefined],
      ['the PR has the full-review label', {}, ['warden: full-review']],
    ])('reviews the full PR and still records a baseline when %s', async (_name, event, labels) => {
      vi.mocked(runSkillTask).mockResolvedValue({ name: 'test-trigger', report: createReport() });
      const baselineFor = vi.fn();
      const context: EventContext = {
        ...incrementalContext,
        ...event,
        pullRequest: { ...incrementalContext.pullRequest!, ...(labels && { labels }) },
      };

      const result = await executeTrigger(incrementalTrigger, { ...mockDeps, context, incremental: { baselineFor } });

      expect(baselineFor).not.toHaveBeenCalled();
      const runnerOptions = vi.mocked(runSkillTask).mock.calls[0]?.[0].runnerOptions;
      expect(runnerOptions?.skipHunks?.size ?? 0).toBe(0);
      expect(result.report?.incremental?.externalId).toMatch(/^warden-incremental:v1:/);
    });

    it('logs why no baseline was found', async () => {
      vi.mocked(runSkillTask).mockResolvedValue({ name: 'test-trigger', report: createReport() });
      const info = vi.spyOn(Sentry.logger, 'info');

      await executeTrigger(incrementalTrigger, {
        ...mockDeps,
        context: incrementalContext,
        incremental: {
          baselineFor: async () => ({
            reason: 'checks_unreadable' as const,
            stats: { path: 'slow' as const, githubCalls: 3 },
          }),
        },
      });

      expect(info).toHaveBeenCalledWith('Incremental review', expect.objectContaining({
        'warden.incremental.outcome': 'no_baseline',
        'warden.incremental.reason': 'checks_unreadable',
        'warden.incremental.lookup_path': 'slow',
        'warden.incremental.github_calls': 3,
      }));
      info.mockRestore();
    });

    it('records why an incomplete run is no baseline, for report mode to log', async () => {
      vi.mocked(runSkillTask).mockResolvedValue({
        name: 'test-trigger',
        report: { ...createReport(), hunkGate: { skippedHunks: 2, pushScoped: false } },
      });

      const result = await executeTrigger(incrementalTrigger, {
        ...mockDeps,
        context: incrementalContext,
        incremental: { baselineFor: async () => ({ reason: 'no_matching_check' as const }) },
      });

      expect(result.report?.incremental).toEqual(expect.objectContaining({
        complete: false,
        incompleteReason: 'gate_skipped_hunks',
      }));
    });

    it('records a run that skipped one oversized file as a baseline without that file', async () => {
      // Regression: one file over maxFileLines kept every run on the PR from saving a baseline.
      vi.mocked(runSkillTask).mockResolvedValue({
        name: 'test-trigger',
        report: { ...createReport(), skippedFiles: [{ filename: 'src/big.ts', reason: 'limit:file_lines' }] },
      });

      const result = await executeTrigger(incrementalTrigger, {
        ...mockDeps,
        context: incrementalContext,
        incremental: { baselineFor: async () => ({ reason: 'no_matching_check' as const }) },
      });

      expect(result.report?.incremental).toEqual(expect.objectContaining({
        complete: true,
        uncoveredFiles: ['src/big.ts'],
      }));
      expect(result.report?.incremental?.incompleteReason).toBeUndefined();
    });

    it('reviews the full PR and still records a baseline when none exists', async () => {
      vi.mocked(runSkillTask).mockResolvedValue({ name: 'test-trigger', report: createReport() });

      const result = await executeTrigger(incrementalTrigger, {
        ...mockDeps,
        context: incrementalContext,
        incremental: { baselineFor: async () => ({ reason: 'no_matching_check' as const }) },
      });

      const runnerOptions = vi.mocked(runSkillTask).mock.calls[0]?.[0].runnerOptions;
      expect(runnerOptions?.skipHunks?.size).toBe(0);
      expect(result.report?.incremental?.carriedRanges).toEqual([]);
      expect(result.report?.incremental?.externalId).toMatch(/^warden-incremental:v1:/);
    });

    it('does not record a baseline when the shared run was aborted', async () => {
      const abortController = new AbortController();
      vi.mocked(runSkillTask).mockImplementation(async () => {
        abortController.abort();
        return { name: 'test-trigger', report: createReport() };
      });

      const result = await executeTrigger(incrementalTrigger, {
        ...mockDeps,
        context: incrementalContext,
        abortController,
        incremental: { baselineFor: async () => ({ reason: 'no_matching_check' as const }) },
      });

      expect(result.report?.incremental?.complete).toBe(false);
    });

    it('falls back to the normal path when the skill cannot be resolved early', async () => {
      vi.mocked(resolveSkillAsync).mockRejectedValue(new Error('skill not found'));
      vi.mocked(runSkillTask).mockResolvedValue({ name: 'test-trigger', report: createReport() });
      const baselineFor = vi.fn();

      const result = await executeTrigger(incrementalTrigger, {
        ...mockDeps,
        context: incrementalContext,
        incremental: { baselineFor },
      });

      expect(baselineFor).not.toHaveBeenCalled();
      expect(result.report?.incremental).toBeUndefined();
      expect(vi.mocked(runSkillTask).mock.calls[0]?.[0].runnerOptions?.skipHunks).toBeUndefined();
    });

    it('reviews the full PR and records nothing when the skill files cannot be hashed', async () => {
      const root = mkdtempSync(join(tmpdir(), 'warden-skill-'));
      writeFileSync(join(root, 'SKILL.md'), '---\nname: test-skill\n---\nReview');
      writeFileSync(join(root, 'big.bin'), '');
      truncateSync(join(root, 'big.bin'), MAX_HASHED_FILE_BYTES + 1);
      vi.mocked(resolveSkillAsync).mockResolvedValue({ name: 'test-skill', description: 'Test', prompt: 'Review', rootDir: root });
      vi.mocked(runSkillTask).mockResolvedValue({ name: 'test-trigger', report: createReport() });
      const baselineFor = vi.fn();
      const logSpy = vi.spyOn(console, 'log');

      try {
        const result = await executeTrigger(incrementalTrigger, {
          ...mockDeps,
          context: incrementalContext,
          incremental: { baselineFor },
        });

        expect(baselineFor).not.toHaveBeenCalled();
        expect(result.report?.incremental).toBeUndefined();
        expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('off, the skill could not be fingerprinted'));
      } finally {
        logSpy.mockRestore();
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('reviews the full PR for skills without incremental on', async () => {
      vi.mocked(runSkillTask).mockResolvedValue({ name: 'test-trigger', report: createReport() });
      const baselineFor = vi.fn();

      const result = await executeTrigger({ ...incrementalTrigger, incremental: false }, {
        ...mockDeps,
        context: incrementalContext,
        incremental: { baselineFor },
      });

      expect(baselineFor).not.toHaveBeenCalled();
      expect(result.report?.incremental).toBeUndefined();
      expect(vi.mocked(runSkillTask).mock.calls[0]?.[0].runnerOptions?.skipHunks).toBeUndefined();
    });

    it('reviews the full PR and warns when incrementalApp is not set', async () => {
      vi.mocked(runSkillTask).mockResolvedValue({ name: 'test-trigger', report: createReport() });
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const baselineFor = vi.fn();

      const result = await executeTrigger({ ...incrementalTrigger, incrementalApp: undefined }, {
        ...mockDeps,
        context: incrementalContext,
        incremental: { baselineFor },
      });

      expect(baselineFor).not.toHaveBeenCalled();
      expect(result.report?.incremental).toBeUndefined();
      expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('defaults.incrementalApp'));
      consoleErrorSpy.mockRestore();
    });

    it('never trusts checks from github-actions, which any workflow on the PR can write', async () => {
      vi.mocked(runSkillTask).mockResolvedValue({ name: 'test-trigger', report: createReport() });
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const baselineFor = vi.fn();

      const result = await executeTrigger({ ...incrementalTrigger, incrementalApp: 'github-actions' }, {
        ...mockDeps,
        context: incrementalContext,
        incremental: { baselineFor },
      });

      expect(baselineFor).not.toHaveBeenCalled();
      expect(result.report?.incremental).toBeUndefined();
      expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('cannot trust checks from github-actions'));
      consoleErrorSpy.mockRestore();
    });
  });

  describe('gate scope', () => {
    const integritySkill = {
      name: 'integrity-review',
      description: 'Integrity review',
      prompt: 'Find sabotage.',
      rootDir: '/warden/builtin-skills/integrity-review',
    };
    const pushFiles = [{ filename: 'package.json', status: 'modified' as const, additions: 1, deletions: 0 }];
    const syncContext: EventContext = {
      ...mockContext,
      action: 'synchronize',
      pullRequest: { ...mockContext.pullRequest!, push: { beforeSha: 'before123', files: pushFiles } },
    };
    const integrityTrigger: ResolvedTrigger = {
      ...mockTrigger,
      name: 'integrity-review',
      skill: 'integrity-review',
      incrementalApp: 'sentry-warden',
    };
    const gatedReport = (overrides: Partial<SkillReport> = {}): SkillReport => ({
      ...createReport(),
      skill: 'integrity-review',
      hunkGate: { skippedHunks: 7, pushScoped: true },
      ...overrides,
    });
    const scopeSource = (coveredSha: string | undefined) => ({
      lastCoveredSha: vi.fn(async (_marker: string, _trustedApp: string) => coveredSha),
      changesSince: vi.fn(async (sha: string) => ({ beforeSha: sha, files: pushFiles })),
    });
    const runContext = () => vi.mocked(runSkillTask).mock.calls[0]?.[0].context;

    beforeEach(() => {
      vi.mocked(resolveSkillAsync).mockResolvedValue(integritySkill);
      vi.mocked(runSkillTask).mockResolvedValue({ name: 'integrity-review', report: gatedReport() });
      vi.mocked(createSkillCheck).mockResolvedValue({ checkRunId: 123, url: 'https://github.com/check/123' });
      vi.mocked(updateSkillCheck).mockResolvedValue(undefined);
    });

    it('gates the full PR and records no marker when the skill cannot be fingerprinted', async () => {
      const tmp = mkdtempSync(join(tmpdir(), 'warden-skill-'));
      const rootDir = join(tmp, 'builtin-skills', 'integrity-review');
      mkdirSync(rootDir, { recursive: true });
      writeFileSync(join(rootDir, 'SKILL.md'), '---\nname: integrity-review\n---\nFind sabotage.');
      writeFileSync(join(rootDir, 'big.bin'), '');
      truncateSync(join(rootDir, 'big.bin'), MAX_HASHED_FILE_BYTES + 1);
      vi.mocked(resolveSkillAsync).mockResolvedValue({ ...integritySkill, rootDir });
      const source = scopeSource('covered123');

      try {
        const result = await executeTrigger(integrityTrigger, { ...mockDeps, context: syncContext, gateScope: source });

        expect(source.lastCoveredSha).not.toHaveBeenCalled();
        expect(runContext()?.pullRequest).toBeDefined();
        expect(runContext()?.pullRequest?.push).toBeUndefined();
        expect(result.report?.gateScope).toBeUndefined();
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('gates every change since the last covered run and records a marker despite gated-out hunks', async () => {
      const source = scopeSource('covered123');

      const result = await executeTrigger(integrityTrigger, { ...mockDeps, context: syncContext, gateScope: source });

      expect(source.lastCoveredSha).toHaveBeenCalledWith(expect.stringMatching(/^warden-scope:v1:/), 'sentry-warden');
      expect(source.changesSince).toHaveBeenCalledWith('covered123');
      expect(runContext()?.pullRequest?.push?.beforeSha).toBe('covered123');
      expect(result.report?.gateScope).toEqual({
        marker: source.lastCoveredSha.mock.calls[0]?.[0],
        complete: true,
      });
    });

    it('gates the full PR when no earlier run covered it, such as after draft-only or cancelled runs', async () => {
      const source = scopeSource(undefined);

      await executeTrigger(integrityTrigger, { ...mockDeps, context: syncContext, gateScope: source });

      expect(source.changesSince).not.toHaveBeenCalled();
      expect(runContext()?.pullRequest?.push).toBeUndefined();
    });

    it('keeps the triggering push when the last covered run is its before commit', async () => {
      const source = scopeSource('before123');

      await executeTrigger(integrityTrigger, { ...mockDeps, context: syncContext, gateScope: source });

      expect(source.changesSince).not.toHaveBeenCalled();
      expect(runContext()?.pullRequest?.push?.beforeSha).toBe('before123');
    });

    it('records no marker when hunks failed', async () => {
      vi.mocked(runSkillTask).mockResolvedValue({ name: 'integrity-review', report: gatedReport({ failedHunks: 1 }) });

      const result = await executeTrigger(integrityTrigger, {
        ...mockDeps,
        context: syncContext,
        gateScope: scopeSource('covered123'),
      });

      expect(result.report?.gateScope?.complete).toBe(false);
    });

    it('keeps the triggering push and logs a notice when incrementalApp is not set', async () => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const source = scopeSource('covered123');

      const result = await executeTrigger({ ...integrityTrigger, incrementalApp: undefined }, {
        ...mockDeps,
        context: syncContext,
        gateScope: source,
      });

      expect(source.lastCoveredSha).not.toHaveBeenCalled();
      expect(runContext()?.pullRequest?.push?.beforeSha).toBe('before123');
      expect(result.report?.gateScope).toBeUndefined();
      expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('defaults.incrementalApp'));
      consoleErrorSpy.mockRestore();
    });

    it('keeps the triggering push when incrementalApp is github-actions', async () => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const source = scopeSource('covered123');

      const result = await executeTrigger({ ...integrityTrigger, incrementalApp: 'github-actions' }, {
        ...mockDeps,
        context: syncContext,
        gateScope: source,
      });

      expect(source.lastCoveredSha).not.toHaveBeenCalled();
      expect(runContext()?.pullRequest?.push?.beforeSha).toBe('before123');
      expect(result.report?.gateScope).toBeUndefined();
      consoleErrorSpy.mockRestore();
    });

    it('leaves skills without a push-scoped gate alone', async () => {
      vi.mocked(resolveSkillAsync).mockResolvedValue({ name: 'test-skill', description: 'Test', prompt: 'Review' });
      vi.mocked(runSkillTask).mockResolvedValue({ name: 'test-trigger', report: createReport() });
      const source = scopeSource('covered123');

      const result = await executeTrigger({ ...mockTrigger, incrementalApp: 'sentry-warden' }, {
        ...mockDeps,
        context: syncContext,
        gateScope: source,
      });

      expect(source.lastCoveredSha).not.toHaveBeenCalled();
      expect(runContext()).toBe(syncContext);
      expect(result.report?.gateScope).toBeUndefined();
    });
  });

  it('runs a plugin trigger as a reviewer, without resolving a skill', async () => {
    let resolved: unknown;
    vi.mocked(runSkillTask).mockImplementation(async (taskOptions) => {
      resolved = await taskOptions.resolveSkill();
      return { name: 'security-review', report: createReport() };
    });
    vi.mocked(createSkillCheck).mockResolvedValue({ checkRunId: 123, url: 'https://github.com/check/123' });
    vi.mocked(updateSkillCheck).mockResolvedValue(undefined);

    await executeTrigger({
      ...mockTrigger,
      name: 'security-review',
      skill: 'security-review',
      failOn: 'high',
      filters: { paths: ['src/**'] },
      plugin: { package: '@sentry/warden-plugin-security-review' },
    }, mockDeps);

    // Asserted outside the mock: executeTrigger catches errors the task throws.
    expect(resolved).toMatchObject({ name: 'security-review', prompt: expect.stringMatching(/^skills:[0-9a-f]+$/) });
    expect(resolveSkillAsync).not.toHaveBeenCalled();
    const reviewer = vi.mocked(runSkillTask).mock.calls[0]?.[0].reviewer;
    expect(reviewer?.settings).toMatchObject({ paths: ['src/**'], failOn: 'high' });
    expect((await reviewer?.load())?.plugin.name).toBe('security-review');
  });

  it('resolves local skills from trigger.skillRoot when provided', async () => {
    const mockReport = createReport();

    vi.mocked(resolveSkillAsync).mockResolvedValue({
      name: 'test-skill',
      description: 'Test skill',
      prompt: 'Review code',
    });
    vi.mocked(runSkillTask).mockImplementation(async (taskOptions) => {
      await taskOptions.resolveSkill();
      return { name: 'test-trigger', report: mockReport };
    });
    vi.mocked(createSkillCheck).mockResolvedValue({ checkRunId: 123, url: 'https://github.com/check/123' });
    vi.mocked(updateSkillCheck).mockResolvedValue(undefined);

    await executeTrigger({ ...mockTrigger, skillRoot: '/org/skills-root' }, mockDeps);

    expect(resolveSkillAsync).toHaveBeenCalledWith(
      'test-skill',
      '/org/skills-root',
      { remote: undefined, offline: false }
    );
  });

  it('resolves built-in base skills without the repo root', async () => {
    const mockReport = createReport();

    vi.mocked(resolveSkillAsync).mockResolvedValue({
      name: 'test-skill',
      description: 'Test skill',
      prompt: 'Review code',
    });
    vi.mocked(runSkillTask).mockImplementation(async (taskOptions) => {
      await taskOptions.resolveSkill();
      return { name: 'test-trigger', report: mockReport };
    });
    vi.mocked(createSkillCheck).mockResolvedValue({ checkRunId: 123, url: 'https://github.com/check/123' });
    vi.mocked(updateSkillCheck).mockResolvedValue(undefined);

    await executeTrigger({ ...mockTrigger, useBuiltinSkill: true }, mockDeps);

    expect(resolveSkillAsync).toHaveBeenCalledWith(
      'test-skill',
      undefined,
      { remote: undefined, offline: false }
    );
  });

  it('uses trigger-level execution defaults instead of merged config defaults', async () => {
    const mockReport = createReport();

    vi.mocked(runSkillTask).mockResolvedValue({ name: 'test-trigger', report: mockReport });
    vi.mocked(createSkillCheck).mockResolvedValue({ checkRunId: 123, url: 'https://github.com/check/123' });
    vi.mocked(updateSkillCheck).mockResolvedValue(undefined);

    await executeTrigger({
      ...mockTrigger,
      batchDelayMs: 250,
      maxContextFiles: 12,
      ignore: { paths: ['**/fixtures/**'] },
      scan: { maxFiles: 5 },
      slicing: { maxContextFiles: 12, filePatterns: [{ pattern: '**/*.snap', mode: 'skip' }] },
      auxiliaryModel: 'anthropic/aux-model',
      auxiliaryEffort: 'high',
      auxiliaryMaxRetries: 9,
    }, {
      ...mockDeps,
    });

    expect(runSkillTask).toHaveBeenCalledWith(
      expect.objectContaining({
        runnerOptions: expect.objectContaining({
          batchDelayMs: 250,
          maxContextFiles: 12,
          ignore: { paths: ['**/fixtures/**'] },
          scan: { maxFiles: 5 },
          slicing: { filePatterns: [{ pattern: '**/*.snap', mode: 'skip' }] },
          auxiliaryModel: 'anthropic/aux-model',
          auxiliaryEffort: 'high',
          auxiliaryMaxRetries: 9,
        }),
      }),
      expect.anything(),
      undefined
    );
  });

  it('passes recalled repository memory to the skill runner as historical evidence', async () => {
    const mockReport = createReport();
    const historicalEvidence = '<historical_evidence>Prefer repository conventions.</historical_evidence>';

    vi.mocked(runSkillTask).mockResolvedValue({ name: 'test-trigger', report: mockReport });
    vi.mocked(createSkillCheck).mockResolvedValue({ checkRunId: 123, url: 'https://github.com/check/123' });
    vi.mocked(updateSkillCheck).mockResolvedValue(undefined);

    await executeTrigger(mockTrigger, { ...mockDeps, historicalEvidence });

    expect(runSkillTask).toHaveBeenCalledWith(
      expect.objectContaining({
        runnerOptions: expect.objectContaining({ historicalEvidence }),
      }),
      expect.anything(),
      undefined
    );
  });

  it('executes a trigger successfully with findings', async () => {
    const mockReport = createReport([
      { id: 'test-1', severity: 'medium', confidence: 'high', title: 'Test finding', description: 'Test' },
    ]);
    const mockRenderResult = createRenderResult();

    vi.mocked(runSkillTask).mockResolvedValue({ name: 'test-trigger', report: mockReport });
    vi.mocked(createSkillCheck).mockResolvedValue({ checkRunId: 123, url: 'https://github.com/check/123' });
    vi.mocked(updateSkillCheck).mockResolvedValue(undefined);
    vi.mocked(renderSkillReport).mockReturnValue(mockRenderResult);

    const result = await executeTrigger(mockTrigger, mockDeps);

    expect(result.triggerName).toBe('test-trigger');
    expect(result.report).toBe(mockReport);
    expect(result.renderResult).toBe(mockRenderResult);
    expect(result.error).toBeUndefined();
    expect(createSkillCheck).toHaveBeenCalledWith(mockOctokit, 'test-skill', {
      owner: 'test-owner',
      repo: 'test-repo',
      headSha: 'abc123',
    });
    expect(updateSkillCheck).toHaveBeenCalledWith(mockOctokit, 123, mockReport, {
      owner: 'test-owner',
      repo: 'test-repo',
      headSha: 'abc123',
      failOn: undefined,
      reportOn: undefined,
      minConfidence: 'medium',
      failCheck: undefined,
    });
  });

  it('carries auxiliaryModel and synthesisModel from the trigger onto the result', async () => {
    const mockReport = createReport();

    vi.mocked(runSkillTask).mockResolvedValue({ name: 'test-trigger', report: mockReport });
    vi.mocked(createSkillCheck).mockResolvedValue({ checkRunId: 123, url: 'https://github.com/check/123' });
    vi.mocked(updateSkillCheck).mockResolvedValue(undefined);

    const result = await executeTrigger({
      ...mockTrigger,
      auxiliaryModel: 'anthropic/aux-model',
      synthesisModel: 'anthropic/synth-model',
    }, mockDeps);

    expect(result.auxiliaryModel).toBe('anthropic/aux-model');
    expect(result.synthesisModel).toBe('anthropic/synth-model');
  });

  it('executes a trigger successfully with no findings', async () => {
    const mockReport = createReport();

    vi.mocked(runSkillTask).mockResolvedValue({ name: 'test-trigger', report: mockReport });
    vi.mocked(createSkillCheck).mockResolvedValue({ checkRunId: 123, url: 'https://github.com/check/123' });
    vi.mocked(updateSkillCheck).mockResolvedValue(undefined);

    const result = await executeTrigger(mockTrigger, mockDeps);

    expect(result.triggerName).toBe('test-trigger');
    expect(result.report).toBe(mockReport);
    expect(result.error).toBeUndefined();
  });

  it('handles skill resolution failure', async () => {
    vi.mocked(runSkillTask).mockResolvedValue({ name: 'test-trigger', error: new Error('Skill not found') });
    vi.mocked(createSkillCheck).mockResolvedValue({ checkRunId: 123, url: 'https://github.com/check/123' });
    vi.mocked(failSkillCheck).mockResolvedValue(undefined);

    const result = await executeTrigger(mockTrigger, mockDeps);

    expect(result.triggerName).toBe('test-trigger');
    expect(result.error).toBeDefined();
    expect(result.report).toBeUndefined();
    expect(failSkillCheck).toHaveBeenCalledWith(
      mockOctokit, 123, expect.objectContaining({ message: 'Skill not found' }),
      { owner: 'test-owner', repo: 'test-repo', headSha: 'abc123' }
    );
  });

  it('handles skill execution failure', async () => {
    vi.mocked(runSkillTask).mockResolvedValue({ name: 'test-trigger', error: new Error('API error') });
    vi.mocked(createSkillCheck).mockResolvedValue({ checkRunId: 123, url: 'https://github.com/check/123' });
    vi.mocked(failSkillCheck).mockResolvedValue(undefined);

    const result = await executeTrigger(mockTrigger, mockDeps);

    expect(result.triggerName).toBe('test-trigger');
    expect(result.error).toBeDefined();
    expect(result.report).toBeUndefined();
    expect(failSkillCheck).toHaveBeenCalledWith(
      mockOctokit, 123, expect.objectContaining({ message: 'API error' }),
      { owner: 'test-owner', repo: 'test-repo', headSha: 'abc123' }
    );
  });

  it('reports invalid Pi model selectors before running the skill', async () => {
    vi.mocked(createSkillCheck).mockResolvedValue({ checkRunId: 123, url: 'https://github.com/check/123' });
    vi.mocked(failSkillCheck).mockResolvedValue(undefined);

    const result = await executeTrigger({
      ...mockTrigger,
      runtime: 'pi',
      model: 'claude-sonnet-4-5',
    }, mockDeps);
    await Sentry.flush(1000);

    expect(runSkillTask).not.toHaveBeenCalled();
    expect(result.triggerName).toBe('test-trigger');
    expect(result.error).toBeInstanceOf(InvalidPiModelSelectorError);
    expect((result.error as Error).message).toBe(
      'Pi runtime model for test-trigger must use provider/model format: claude-sonnet-4-5'
    );
    expect(failSkillCheck).toHaveBeenCalledWith(
      mockOctokit, 123, expect.objectContaining({
        message: 'Pi runtime model for test-trigger must use provider/model format: claude-sonnet-4-5',
      }),
      { owner: 'test-owner', repo: 'test-repo', headSha: 'abc123' }
    );
    expect(capturedEvents).toContainEqual(
      expect.objectContaining({
        tags: expect.objectContaining({
          'warden.error.code': 'invalid_model_selector',
          'warden.trigger.name': 'test-trigger',
        }),
        fingerprint: ['warden', 'invalid_model_selector'],
      })
    );
  });

  it('treats a report with error as a trigger failure', async () => {
    // runSkillTask now populates report even on failure; the action must
    // still route the skill check to the fail path.
    const failedReport = {
      skill: 'test-skill',
      summary: 'test-skill: failed (all_hunks_failed)',
      findings: [],
      error: { code: 'all_hunks_failed' as const, message: 'All 2 chunks failed to analyze.' },
    };
    vi.mocked(runSkillTask).mockResolvedValue({
      name: 'test-trigger',
      report: failedReport,
      error: new Error('All 2 chunks failed to analyze.'),
    });
    vi.mocked(createSkillCheck).mockResolvedValue({ checkRunId: 123, url: 'https://github.com/check/123' });
    vi.mocked(failSkillCheck).mockResolvedValue(undefined);

    const result = await executeTrigger(mockTrigger, mockDeps);

    expect(result.error).toBeDefined();
    expect(result.report).toBeUndefined();
    expect(failSkillCheck).toHaveBeenCalled();
  });

  it('reports sanitized provider diagnostics to Sentry', async () => {
    const failedReport = {
      skill: 'test-skill',
      summary: 'test-skill: failed (provider_unavailable)',
      findings: [],
      error: { code: 'provider_unavailable' as const, message: 'Provider unavailable.' },
    };
    const error = new SkillRunnerError('Provider unavailable.', {
      code: 'provider_unavailable',
      providerContext: {
        runtime: 'pi',
        provider: 'openai',
        model: 'gpt-test-2026',
        status: 'provider_error',
        responseId: 'resp_123',
        attempts: 2,
        message: 'Authorization: Bearer [redacted]',
      },
    });
    vi.mocked(runSkillTask).mockResolvedValue({
      name: 'test-trigger',
      report: failedReport,
      error,
    });
    vi.mocked(createSkillCheck).mockResolvedValue({ checkRunId: 123, url: 'https://github.com/check/123' });
    vi.mocked(failSkillCheck).mockResolvedValue(undefined);

    const result = await executeTrigger(mockTrigger, mockDeps);
    await Sentry.flush(1000);

    expect(result.error).toBe(error);
    expect(capturedEvents).toContainEqual(
      expect.objectContaining({
        tags: expect.objectContaining({
          'gen_ai.provider.name': 'openai',
          'gen_ai.request.model': 'gpt-test-2026',
          'warden.error.code': 'provider_unavailable',
        }),
        contexts: expect.objectContaining({
          provider_error: expect.objectContaining({
            runtime: 'pi',
            provider: 'openai',
            model: 'gpt-test-2026',
            status: 'provider_error',
            responseId: 'resp_123',
            attempts: 2,
            message: 'Authorization: Bearer [redacted]',
          }),
        }),
      }),
    );
    expect(JSON.stringify(capturedEvents)).not.toContain(mockDeps.anthropicApiKey);
  });

  it('continues if check creation fails', async () => {
    const mockReport = createReport();

    vi.mocked(runSkillTask).mockResolvedValue({ name: 'test-trigger', report: mockReport });
    vi.mocked(createSkillCheck).mockRejectedValue(new Error('Rate limited'));

    const result = await executeTrigger(mockTrigger, mockDeps);

    expect(result.triggerName).toBe('test-trigger');
    expect(result.report).toBe(mockReport);
    expect(result.error).toBeUndefined();
  });

  it('skips check writes when no check reporter is provided', async () => {
    const mockReport = createReport();

    vi.mocked(runSkillTask).mockResolvedValue({ name: 'test-trigger', report: mockReport });

    const result = await executeTrigger(mockTrigger, { ...mockDeps, checks: undefined });

    expect(createSkillCheck).not.toHaveBeenCalled();
    expect(updateSkillCheck).not.toHaveBeenCalled();
    expect(result.triggerName).toBe('test-trigger');
    expect(result.report).toBe(mockReport);
  });

  it('uses trigger-specific failOn over global', async () => {
    const mockReport = createReport([
      { id: 'test-1', severity: 'high', confidence: 'high', title: 'Test', description: 'Test' },
    ]);
    const mockRenderResult = createRenderResult();
    mockRenderResult.review = { event: 'REQUEST_CHANGES', body: '', comments: [] };

    vi.mocked(runSkillTask).mockResolvedValue({ name: 'test-trigger', report: mockReport });
    vi.mocked(createSkillCheck).mockResolvedValue({ checkRunId: 123, url: 'https://github.com/check/123' });
    vi.mocked(updateSkillCheck).mockResolvedValue(undefined);
    vi.mocked(renderSkillReport).mockReturnValue(mockRenderResult);

    const triggerWithFailOn: ResolvedTrigger = {
      ...mockTrigger,
      failOn: 'high',
    };

    const depsWithGlobalFailOn = {
      ...mockDeps,
      globalFailOn: 'medium' as const,
    };

    const result = await executeTrigger(triggerWithFailOn, depsWithGlobalFailOn);

    expect(result.failOn).toBe('high'); // Trigger-specific takes precedence
  });

  it('uses global failOn when trigger does not specify', async () => {
    const mockReport = createReport();

    vi.mocked(runSkillTask).mockResolvedValue({ name: 'test-trigger', report: mockReport });
    vi.mocked(createSkillCheck).mockResolvedValue({ checkRunId: 123, url: 'https://github.com/check/123' });
    vi.mocked(updateSkillCheck).mockResolvedValue(undefined);

    const depsWithGlobalFailOn = {
      ...mockDeps,
      globalFailOn: 'medium' as const,
    };

    const result = await executeTrigger(mockTrigger, depsWithGlobalFailOn);

    expect(result.failOn).toBe('medium');
  });

  it('passes requestChanges and failCheck through from trigger', async () => {
    const mockReport = createReport([
      { id: 'test-1', severity: 'high', confidence: 'high', title: 'Test', description: 'Test' },
    ]);
    const mockRenderResult = createRenderResult();

    vi.mocked(runSkillTask).mockResolvedValue({ name: 'test-trigger', report: mockReport });
    vi.mocked(createSkillCheck).mockResolvedValue({ checkRunId: 123, url: 'https://github.com/check/123' });
    vi.mocked(updateSkillCheck).mockResolvedValue(undefined);
    vi.mocked(renderSkillReport).mockReturnValue(mockRenderResult);

    const triggerWithFlags: ResolvedTrigger = {
      ...mockTrigger,
      requestChanges: false,
      failCheck: true,
    };

    const result = await executeTrigger(triggerWithFlags, mockDeps);

    expect(result.requestChanges).toBe(false);
    expect(result.failCheck).toBe(true);
  });

  it('uses global requestChanges and failCheck when trigger does not specify', async () => {
    const mockReport = createReport();

    vi.mocked(runSkillTask).mockResolvedValue({ name: 'test-trigger', report: mockReport });
    vi.mocked(createSkillCheck).mockResolvedValue({ checkRunId: 123, url: 'https://github.com/check/123' });
    vi.mocked(updateSkillCheck).mockResolvedValue(undefined);

    const depsWithGlobals = {
      ...mockDeps,
      globalRequestChanges: false,
      globalFailCheck: true,
    };

    const result = await executeTrigger(mockTrigger, depsWithGlobals);

    expect(result.requestChanges).toBe(false);
    expect(result.failCheck).toBe(true);
  });

  it('skips check creation for non-PR events', async () => {
    const mockReport = createReport();

    vi.mocked(runSkillTask).mockResolvedValue({ name: 'test-trigger', report: mockReport });

    const nonPRContext: EventContext = {
      ...mockContext,
      pullRequest: undefined,
    };

    const result = await executeTrigger(mockTrigger, { ...mockDeps, context: nonPRContext });

    expect(createSkillCheck).not.toHaveBeenCalled();
    expect(result.triggerName).toBe('test-trigger');
    expect(result.report).toBe(mockReport);
  });

  it('carries skillExecutionId and captures onFindingProcessing events regardless of verbosity', async () => {
    const rejectedFinding: Finding = {
      id: 'test-1',
      severity: 'medium',
      confidence: 'high',
      title: 'Test finding',
      description: 'Test',
    };
    const mockReport = createReport();
    const event: FindingProcessingEvent = {
      stage: 'verification',
      action: 'rejected',
      finding: rejectedFinding,
      reason: 'not real',
    };

    vi.mocked(runSkillTask).mockImplementation(async (_taskOptions, callbacks) => {
      callbacks.onFindingProcessing?.('test-trigger', event);
      return { name: 'test-trigger', report: mockReport };
    });
    vi.mocked(createSkillCheck).mockResolvedValue({ checkRunId: 123, url: 'https://github.com/check/123' });
    vi.mocked(updateSkillCheck).mockResolvedValue(undefined);

    const result = await executeTrigger(
      { ...mockTrigger, skillExecutionId: 'exec-abc123' },
      mockDeps
    );

    expect(result.skillExecutionId).toBe('exec-abc123');
    expect(result.findingProcessingEvents).toEqual([event]);
  });
});
