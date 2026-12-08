import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { copyFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Octokit } from '@octokit/rest';
import type { ActionInputs } from '../inputs.js';
import type { EventContext, SkillReport, Finding } from '../../types/index.js';
import type { ExistingComment } from '../../output/dedup.js';
import type * as BaseWorkflow from './base.js';

// -----------------------------------------------------------------------------
// Fixtures Directory
// -----------------------------------------------------------------------------

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const FIXTURES_DIR = join(__dirname, '__fixtures__');
const ACTION_MISMATCH_FIXTURES_DIR = join(FIXTURES_DIR, 'action-mismatch');
const BASE_ONLY_FIXTURES_DIR = join(FIXTURES_DIR, 'base-only');
const DUPLICATE_TRIGGER_FIXTURES_DIR = join(FIXTURES_DIR, 'duplicate-trigger');
const NO_MATCH_FIXTURES_DIR = join(FIXTURES_DIR, 'no-match');
const NO_MATCH_RUNTIME_CLAUDE_FIXTURES_DIR = join(FIXTURES_DIR, 'no-match-runtime-claude');
const NO_CONFIG_FIXTURES_DIR = join(FIXTURES_DIR, 'no-config');
const PARTIAL_MATCH_FIXTURES_DIR = join(FIXTURES_DIR, 'partial-match');
const RUNTIME_CLAUDE_FIXTURES_DIR = join(FIXTURES_DIR, 'runtime-claude');
const EMPTY_AUXILIARY_MODEL_FIXTURES_DIR = join(FIXTURES_DIR, 'empty-auxiliary-model');
const LAYERED_AUXILIARY_MODEL_FIXTURES_DIR = join(FIXTURES_DIR, 'layered-auxiliary-model');
const NO_MATCH_EMPTY_AUXILIARY_MODEL_FIXTURES_DIR = join(FIXTURES_DIR, 'no-match-empty-auxiliary-model');
const SCHEDULE_ONLY_FIXTURES_DIR = join(FIXTURES_DIR, 'schedule');
const INCREMENTAL_FIXTURES_DIR = join(FIXTURES_DIR, 'incremental');
const INCREMENTAL_NO_APP_FIXTURES_DIR = join(FIXTURES_DIR, 'incremental-no-app');
const EVENT_PAYLOAD_PATH = join(FIXTURES_DIR, 'event-payloads/pull_request_opened.json');
const PR_HEAD_SHA = 'abc123def456';
const PREVIOUS_HEAD_SHA = 'previous123sha456';

// -----------------------------------------------------------------------------
// Mocks - ONLY external boundaries: LLM calls
// -----------------------------------------------------------------------------

// Mock skill task runner - calls Claude Code SDK (LLM)
vi.mock('../../cli/output/tasks.js', async () => {
  const actual: Record<string, unknown> = await vi.importActual('../../cli/output/tasks.js');
  return {
    ...actual,
    runSkillTask: vi.fn(),
  };
});

// Mock deduplication - has LLM calls (deduplicateFindings) and GitHub API calls (fetchExistingComments)
// Keep pure functions real
vi.mock('../../output/dedup.js', async () => {
  const actual = await vi.importActual('../../output/dedup.js');
  return {
    ...actual,
    // Mock functions that make LLM calls
    deduplicateFindings: vi.fn((findings) =>
      Promise.resolve({ newFindings: findings, duplicateActions: [] })
    ),
    // Mock functions that make GitHub API calls
    fetchExistingComments: vi.fn(() => Promise.resolve([])),
    processDuplicateActions: vi.fn(() => Promise.resolve({ updated: 0, reacted: 0, skipped: 0, failed: 0 })),
  };
});

// Mock fix evaluation - has LLM calls
vi.mock('../fix-evaluation/index.js', () => ({
  evaluateFixAttempts: vi.fn(() =>
    Promise.resolve({
      toResolve: [],
      toReply: [],
      skipped: 0,
      evaluated: 0,
      failedEvaluations: 0,
      uniqueFindingsEvaluated: 0,
      uniqueFindingsCodeChanged: 0,
      uniqueFindingsResolved: 0,
      usage: { inputTokens: 0, outputTokens: 0, costUSD: 0 },
    })
  ),
  postThreadReply: vi.fn(() => Promise.resolve()),
}));

// Mock base utilities that call process.exit or need system access
vi.mock('./base.js', async () => {
  const actual = await vi.importActual<typeof BaseWorkflow>('./base.js');
  const mockedSetFailed = vi.fn((msg: string): never => {
    throw new Error(`setFailed: ${msg}`);
  });
  return {
    ...actual,
    setFailed: mockedSetFailed,
    ensureClaudeAuth: vi.fn((inputs: ActionInputs): void => {
      if (inputs.anthropicApiKey || inputs.oauthToken) {
        return;
      }
      mockedSetFailed(
        'Authentication not found. Provide an API key via anthropic-api-key input, ' +
          'WARDEN_ANTHROPIC_API_KEY env var, or OAuth token via CLAUDE_CODE_OAUTH_TOKEN env var.'
      );
    }),
    findClaudeCodeExecutable: vi.fn(() => '/usr/local/bin/claude'),
    prepareRuntimeEnvironment: vi.fn((triggers: Iterable<{ runtime?: string }>, inputs: ActionInputs) => {
      const usesClaude = Array.from(triggers).some((trigger) => (trigger.runtime ?? 'pi') === 'claude');
      if (!usesClaude) {
        return Promise.resolve({});
      }
      if (!inputs.anthropicApiKey && !inputs.oauthToken) {
        mockedSetFailed(
          'Authentication not found. Provide an API key via anthropic-api-key input, ' +
            'WARDEN_ANTHROPIC_API_KEY env var, or OAuth token via CLAUDE_CODE_OAUTH_TOKEN env var.'
        );
      }
      return Promise.resolve({ pathToClaudeCodeExecutable: '/usr/local/bin/claude' });
    }),
    getAuthenticatedBotLogin: vi.fn(() => Promise.resolve('warden[bot]')),
    writeFindingsOutput: vi.fn(actual.writeFindingsOutput),
    writeFindingsOutputLive: vi.fn(actual.writeFindingsOutputLive),
    clearStaleDoneMarker: vi.fn(actual.clearStaleDoneMarker),
    clearStaleFindingsOutput: vi.fn(),
  };
});

// Import after mocks
import { runSkillTask } from '../../cli/output/tasks.js';
import { fetchExistingComments, deduplicateFindings, processDuplicateActions } from '../../output/dedup.js';
import { evaluateFixAttempts } from '../fix-evaluation/index.js';
import {
  clearStaleFindingsOutput,
  setFailed,
  writeFindingsOutput,
  writeFindingsOutputLive,
} from './base.js';
import { runPRWorkflow } from './pr-workflow.js';
import { clearSkillsCache } from '../../skills/loader.js';
import { AsyncWorkQueue } from '../../utils/index.js';
import { buildFindingsOutput } from '../../reporting/output.js';
import { Sentry } from '../../sentry.js';
import { readUncoveredMarker } from '../incremental.js';

// Type the mocks
const mockRunSkillTask = vi.mocked(runSkillTask);
const mockFetchExistingComments = vi.mocked(fetchExistingComments);
const mockDeduplicateFindings = vi.mocked(deduplicateFindings);
const mockProcessDuplicateActions = vi.mocked(processDuplicateActions);
const mockEvaluateFixAttempts = vi.mocked(evaluateFixAttempts);
const mockSetFailed = vi.mocked(setFailed);
const mockWriteFindingsOutput = vi.mocked(writeFindingsOutput);
const mockWriteFindingsOutputLive = vi.mocked(writeFindingsOutputLive);
const mockClearStaleFindingsOutput = vi.mocked(clearStaleFindingsOutput);

// Type helper for mocking Octokit responses
type GetPullResponse = Awaited<ReturnType<Octokit['pulls']['get']>>;
type ListReviewsResponse = Awaited<ReturnType<Octokit['pulls']['listReviews']>>;

// -----------------------------------------------------------------------------
// Mock Octokit Factory
// -----------------------------------------------------------------------------

interface MockOctokitOptions {
  prFiles?: {
    filename: string;
    status: string;
    additions: number;
    deletions: number;
    patch?: string;
  }[];
}

function createGetPullResponse(headSha = PR_HEAD_SHA): GetPullResponse {
  return {
    data: {
      head: { sha: headSha },
    },
  } as GetPullResponse;
}

function createMockOctokit(options: MockOctokitOptions = {}): Octokit {
  const defaultFiles = [
    {
      filename: 'src/test.ts',
      status: 'modified',
      additions: 10,
      deletions: 5,
      patch: '@@ -1,5 +1,10 @@\n+console.log("test")',
    },
  ];

  const files = options.prFiles ?? defaultFiles;
  let nextCheckRunId = 1;

  return {
    paginate: vi.fn(() => Promise.resolve(files)),
    pulls: {
      get: vi.fn(() => Promise.resolve(createGetPullResponse())),
      listFiles: vi.fn(),
      listReviews: vi.fn(() => Promise.resolve({ data: [] })),
      createReview: vi.fn(() => Promise.resolve({ data: {} })),
      updateReviewComment: vi.fn(() => Promise.resolve({ data: {} })),
      dismissReview: vi.fn(() => Promise.resolve({ data: {} })),
    },
    checks: {
      create: vi.fn(() =>
        Promise.resolve({
          data: {
            id: nextCheckRunId++,
            html_url: `https://example.com/check/${nextCheckRunId - 1}`,
          },
        })
      ),
      update: vi.fn(() => Promise.resolve({ data: {} })),
      get: vi.fn(() => Promise.resolve({ data: { output: { title: 'Check title', summary: 'Check summary', text: null } } })),
    },
    apps: {
      getAuthenticated: vi.fn(() => Promise.resolve({ data: { slug: 'warden' } })),
    },
    graphql: vi.fn(() =>
      Promise.resolve({
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: [],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      })
    ),
    reactions: {
      createForPullRequestReviewComment: vi.fn(() => Promise.resolve({ data: {} })),
    },
  } as unknown as Octokit;
}

// -----------------------------------------------------------------------------
// Test Fixtures
// -----------------------------------------------------------------------------

function createDefaultInputs(overrides: Partial<ActionInputs> = {}): ActionInputs {
  return {
    anthropicApiKey: 'test-api-key',
    oauthToken: '',
    githubToken: 'test-github-token',
    mode: 'run',
    configPath: 'warden.toml',
    maxFindings: 50,
    postChecks: true,
    parallel: 2,
    ...overrides,
  };
}

function createFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: 'finding-1',
    severity: 'high',
    title: 'Test Finding',
    description: 'This is a test finding',
    location: { path: 'src/test.ts', startLine: 10 },
    ...overrides,
  };
}

function createSkillReport(overrides: Partial<SkillReport> = {}): SkillReport {
  return {
    skill: 'test-skill',
    summary: 'Test summary',
    findings: [],
    ...overrides,
  };
}

function createEventContext(repoPath: string): EventContext {
  return {
    eventType: 'pull_request',
    action: 'opened',
    repository: {
      owner: 'test-owner',
      name: 'test-repo',
      fullName: 'test-owner/test-repo',
      defaultBranch: 'main',
    },
    pullRequest: {
      number: 123,
      title: 'Test PR',
      body: 'Test body',
      author: 'test-user',
      baseBranch: 'main',
      headBranch: 'feature',
      headSha: PR_HEAD_SHA,
      baseSha: 'base123sha456',
      files: [],
    },
    repoPath,
  };
}

function writeFindingsArtifact(
  reports: SkillReport[],
  triggerResults: NonNullable<Parameters<typeof buildFindingsOutput>[3]>['triggerResults'],
  mutate?: (output: ReturnType<typeof buildFindingsOutput>) => void
): string {
  const tempDir = mkdtempSync(join(tmpdir(), 'warden-report-mode-'));
  const filePath = join(tempDir, 'warden-findings.json');
  const output = buildFindingsOutput(reports, createEventContext(FIXTURES_DIR), [], {
    timestamp: '2026-01-01T00:00:00.000Z',
    runId: '123',
    triggerResults,
  });
  mutate?.(output);
  writeFileSync(filePath, JSON.stringify(output, null, 2));
  return filePath;
}

function duplicateTriggerId(reportOn: 'high' | 'low'): string {
  return JSON.stringify({
    skill: 'test-skill',
    reportOn,
    type: 'pull_request',
    actions: ['opened', 'synchronize'],
  });
}

function createExistingWardenComment(overrides: Partial<ExistingComment> = {}): ExistingComment {
  return {
    id: 1,
    path: 'src/test.ts',
    line: 10,
    title: 'SQL injection',
    description: 'User input in query',
    contentHash: 'abc',
    isWarden: true,
    isResolved: false,
    threadId: 'thread-1',
    originalCommitSha: PREVIOUS_HEAD_SHA,
    ...overrides,
  };
}

// -----------------------------------------------------------------------------
// Tests
// -----------------------------------------------------------------------------

describe('runPRWorkflow', () => {
  let mockOctokit: Octokit;
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetAllMocks();
    clearSkillsCache();
    mockOctokit = createMockOctokit();

    // Default: skill runs successfully with no findings
    mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report: createSkillReport() });
    mockWriteFindingsOutput.mockReturnValue('/tmp/warden-findings.json');

    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleLogSpy.mockRestore();
    consoleErrorSpy.mockRestore();
    consoleWarnSpy.mockRestore();
  });

  describe('split action modes', () => {
    it('analyze mode writes findings without creating GitHub checks or reviews', async () => {
      const finding = createFinding();
      const report = createSkillReport({ findings: [finding] });
      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report });

      await runPRWorkflow(
        mockOctokit,
        createDefaultInputs({ mode: 'analyze' }),
        'pull_request',
        EVENT_PAYLOAD_PATH,
        FIXTURES_DIR
      );

      expect(mockRunSkillTask).toHaveBeenCalledTimes(1);
      expect(mockOctokit.checks.create).not.toHaveBeenCalled();
      expect(mockOctokit.checks.update).not.toHaveBeenCalled();
      expect(mockOctokit.pulls.createReview).not.toHaveBeenCalled();
      expect(mockWriteFindingsOutput).toHaveBeenCalledWith(
        [report],
        expect.objectContaining({
          repository: expect.objectContaining({ fullName: 'test-owner/test-repo' }),
        }),
        [],
        expect.objectContaining({
          triggerResults: [
            expect.objectContaining({
              triggerName: 'test-skill',
              skillName: 'test-skill',
              report,
            }),
          ],
          skillExecutions: [expect.objectContaining({ report, skillExecutionId: expect.any(String) })],
          configuredSkills: [{ name: 'test-skill', triggered: true }],
        })
      );
    });

    it('analyze mode with incremental review skips hunks an earlier clean run reviewed', async () => {
      const prFiles = [
        {
          filename: 'src/test.ts',
          status: 'modified',
          additions: 1,
          deletions: 0,
          patch: '@@ -1,5 +1,10 @@\n+console.log("test")',
          sha: 'b'.repeat(40),
        },
      ];
      let baselineChecks: unknown[] = [];
      const octokit = mockOctokit as unknown as {
        paginate: ReturnType<typeof vi.fn>;
        pulls: { listCommits: ReturnType<typeof vi.fn> };
        checks: { listForRef: ReturnType<typeof vi.fn> };
        repos: { compareCommitsWithBasehead: ReturnType<typeof vi.fn> };
      };
      octokit.pulls.listCommits = vi.fn();
      octokit.paginate.mockImplementation((method: unknown) =>
        Promise.resolve(
          method === octokit.pulls.listCommits
            ? [{ sha: PREVIOUS_HEAD_SHA }, { sha: PR_HEAD_SHA }]
            : prFiles
        )
      );
      octokit.checks.listForRef = vi.fn(() => Promise.resolve({ data: { check_runs: baselineChecks } }));
      octokit.repos = {
        compareCommitsWithBasehead: vi.fn(() => Promise.resolve({ data: { status: 'ahead', files: prFiles } })),
      };
      // The next push replaces the first run's head.
      const payloadDir = mkdtempSync(join(tmpdir(), 'warden-sync-'));
      const syncPayloadPath = join(payloadDir, 'pull_request_synchronize.json');
      const opened = JSON.parse(readFileSync(EVENT_PAYLOAD_PATH, 'utf-8'));
      writeFileSync(syncPayloadPath, JSON.stringify({ ...opened, action: 'synchronize', before: PREVIOUS_HEAD_SHA }));

      const firstReport = createSkillReport();
      mockRunSkillTask.mockResolvedValueOnce({ name: 'test-trigger', report: firstReport });
      await runPRWorkflow(
        mockOctokit,
        createDefaultInputs({ mode: 'analyze' }),
        'pull_request',
        EVENT_PAYLOAD_PATH,
        INCREMENTAL_FIXTURES_DIR
      );

      expect(mockRunSkillTask.mock.calls[0]?.[0].runnerOptions?.skipHunks?.size).toBe(0);
      const externalId = firstReport.incremental?.externalId;
      expect(externalId).toMatch(/^warden-incremental:v1:/);
      expect(firstReport.incremental?.complete).toBe(true);

      baselineChecks = [
        {
          name: 'warden: test-skill',
          status: 'completed',
          conclusion: 'success',
          external_id: `${externalId}@base123sha456`,
          app: { slug: 'sentry-warden' },
        },
      ];
      mockRunSkillTask.mockResolvedValueOnce({ name: 'test-trigger', report: createSkillReport() });
      octokit.paginate.mockClear();
      await runPRWorkflow(
        mockOctokit,
        createDefaultInputs({ mode: 'analyze' }),
        'pull_request',
        syncPayloadPath,
        INCREMENTAL_FIXTURES_DIR
      );
      rmSync(payloadDir, { recursive: true, force: true });

      const skipHunks = mockRunSkillTask.mock.calls[1]?.[0].runnerOptions?.skipHunks;
      expect([...(skipHunks?.get('src/test.ts') ?? [])]).toEqual([0]);
      // The replaced head had the baseline, so no commit walk.
      expect(octokit.checks.listForRef).toHaveBeenCalledTimes(1);
      expect(octokit.checks.listForRef).toHaveBeenCalledWith(
        expect.objectContaining({ ref: PREVIOUS_HEAD_SHA })
      );
      expect(octokit.paginate).not.toHaveBeenCalledWith(octokit.pulls.listCommits, expect.anything(), expect.anything());
    });

    it('analyze mode reviews the full PR when incrementalApp is not set', async () => {
      mockRunSkillTask.mockResolvedValueOnce({ name: 'test-trigger', report: createSkillReport() });
      await runPRWorkflow(
        mockOctokit,
        createDefaultInputs({ mode: 'analyze' }),
        'pull_request',
        EVENT_PAYLOAD_PATH,
        INCREMENTAL_NO_APP_FIXTURES_DIR
      );

      expect(mockRunSkillTask.mock.calls[0]?.[0].runnerOptions?.skipHunks).toBeUndefined();
      expect(consoleErrorSpy).toHaveBeenCalledWith(expect.stringContaining('defaults.incrementalApp'));
    });

    it('analyze mode does not look up baselines when no skill has incremental on', async () => {
      const octokit = mockOctokit as unknown as { checks: { listForRef: ReturnType<typeof vi.fn> } };
      octokit.checks.listForRef = vi.fn();
      mockRunSkillTask.mockResolvedValueOnce({ name: 'test-trigger', report: createSkillReport() });
      await runPRWorkflow(
        mockOctokit,
        createDefaultInputs({ mode: 'analyze' }),
        'pull_request',
        EVENT_PAYLOAD_PATH,
        FIXTURES_DIR
      );

      expect(mockRunSkillTask.mock.calls[0]?.[0].runnerOptions?.skipHunks).toBeUndefined();
      expect(octokit.checks.listForRef).not.toHaveBeenCalled();
    });

    it('analyze mode lists a schedule-only skill as configured but not triggered on a PR run', async () => {
      await runPRWorkflow(
        mockOctokit,
        createDefaultInputs({ mode: 'analyze' }),
        'pull_request',
        EVENT_PAYLOAD_PATH,
        SCHEDULE_ONLY_FIXTURES_DIR
      );

      expect(mockRunSkillTask).not.toHaveBeenCalled();
      expect(mockWriteFindingsOutput).toHaveBeenCalledWith(
        [],
        expect.objectContaining({
          repository: expect.objectContaining({ fullName: 'test-owner/test-repo' }),
        }),
        [],
        expect.objectContaining({
          triggerResults: [],
          configuredSkills: [{ name: 'test-skill', triggered: false }],
        })
      );
    });

    it('analyze mode carries auxiliaryModel and synthesisModel from the resolved trigger into skillExecutions', async () => {
      const report = createSkillReport();
      mockRunSkillTask.mockResolvedValue({ name: 'org-skill', report });

      await runPRWorkflow(
        mockOctokit,
        createDefaultInputs({
          mode: 'analyze',
          baseConfigPath: '.warden-org/warden.toml',
          baseSkillRoot: '.warden-org',
        }),
        'pull_request',
        EVENT_PAYLOAD_PATH,
        LAYERED_AUXILIARY_MODEL_FIXTURES_DIR
      );

      const [, , , finalOptions] = mockWriteFindingsOutput.mock.calls[0]!;
      expect(finalOptions?.skillExecutions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            auxiliaryModel: 'anthropic/org-aux-model',
          }),
        ])
      );
    });

    it('analyze mode includes configuredSkills in the live findings snapshot', async () => {
      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report: createSkillReport({ skill: 'test-skill' }) });

      await runPRWorkflow(
        mockOctokit,
        createDefaultInputs({ mode: 'analyze' }),
        'pull_request',
        EVENT_PAYLOAD_PATH,
        FIXTURES_DIR
      );

      expect(mockWriteFindingsOutputLive).toHaveBeenCalledTimes(1);
      const [, , , liveOptions] = mockWriteFindingsOutputLive.mock.calls[0]!;
      expect(liveOptions?.configuredSkills).toEqual([{ name: 'test-skill', triggered: true }]);
    });

    it('report mode carries skillExecutionId and resolvedDefaults into the final findings output', async () => {
      const finding = createFinding();
      const report = createSkillReport({ findings: [finding] });
      const findingsFile = writeFindingsArtifact([report], [
        {
          triggerName: 'test-skill',
          skillName: 'test-skill',
          report,
        },
      ]);

      try {
        await runPRWorkflow(
          mockOctokit,
          createDefaultInputs({ mode: 'report', findingsFile }),
          'pull_request',
          EVENT_PAYLOAD_PATH,
          FIXTURES_DIR
        );
      } finally {
        rmSync(dirname(findingsFile), { recursive: true, force: true });
      }

      const [, , , finalOptions] = mockWriteFindingsOutput.mock.calls[0]!;
      expect(finalOptions?.skillExecutions).toEqual([
        expect.objectContaining({ skillExecutionId: expect.any(String), triggerName: 'test-skill' }),
      ]);
      expect(finalOptions?.resolvedDefaults).toBeDefined();
    });

    it('preserves the canonical analyze artifact when report mode starts', async () => {
      const report = createSkillReport({ findings: [createFinding()] });
      const sourceFindingsFile = writeFindingsArtifact([report], [
        {
          triggerName: 'test-skill',
          skillName: 'test-skill',
          report,
        },
      ]);
      const reportRepoPath = mkdtempSync(join(tmpdir(), 'warden-report-repo-'));
      cpSync(FIXTURES_DIR, reportRepoPath, { recursive: true });
      const findingsFile = join(reportRepoPath, 'warden-findings.json');
      copyFileSync(sourceFindingsFile, findingsFile);
      const previousGithubWorkspace = process.env['GITHUB_WORKSPACE'];
      process.env['GITHUB_WORKSPACE'] = reportRepoPath;

      try {
        await runPRWorkflow(
          mockOctokit,
          createDefaultInputs({ mode: 'report', findingsFile }),
          'pull_request',
          EVENT_PAYLOAD_PATH,
          reportRepoPath
        );

        expect(mockClearStaleFindingsOutput).toHaveBeenCalledWith(
          reportRepoPath,
          { preservePayload: true }
        );
      } finally {
        if (previousGithubWorkspace === undefined) {
          delete process.env['GITHUB_WORKSPACE'];
        } else {
          process.env['GITHUB_WORKSPACE'] = previousGithubWorkspace;
        }
        rmSync(dirname(sourceFindingsFile), { recursive: true, force: true });
        rmSync(reportRepoPath, { recursive: true, force: true });
      }
    });

    it('report mode round-trips analyze mode\'s auxiliaryModel/synthesisModel through the replay artifact', async () => {
      // Regression: analyze mode's TriggerResult carries these two model
      // lanes, but the replay artifact used to drop them, so report mode's
      // export permanently lost them even though analyze mode had them.
      const finding = createFinding();
      const report = createSkillReport({ findings: [finding] });
      const findingsFile = writeFindingsArtifact([report], [
        {
          triggerName: 'test-skill',
          skillName: 'test-skill',
          report,
          auxiliaryModel: 'anthropic/aux-model',
          synthesisModel: 'anthropic/synth-model',
        },
      ]);

      try {
        await runPRWorkflow(
          mockOctokit,
          createDefaultInputs({ mode: 'report', findingsFile }),
          'pull_request',
          EVENT_PAYLOAD_PATH,
          FIXTURES_DIR
        );
      } finally {
        rmSync(dirname(findingsFile), { recursive: true, force: true });
      }

      const [, , , finalOptions] = mockWriteFindingsOutput.mock.calls[0]!;
      expect(finalOptions?.skillExecutions).toEqual([
        expect.objectContaining({
          auxiliaryModel: 'anthropic/aux-model',
          synthesisModel: 'anthropic/synth-model',
        }),
      ]);
    });

    it('analyze mode fails when the findings artifact cannot be written', async () => {
      const report = createSkillReport({ findings: [createFinding()] });
      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report });
      mockWriteFindingsOutput.mockImplementationOnce(() => {
        throw new Error('Disk full');
      });

      await expect(
        runPRWorkflow(
          mockOctokit,
          createDefaultInputs({ mode: 'analyze' }),
          'pull_request',
          EVENT_PAYLOAD_PATH,
          FIXTURES_DIR
        )
      ).rejects.toThrow('setFailed');

      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining('Failed to write findings output: Error: Disk full')
      );
      expect(mockOctokit.checks.create).not.toHaveBeenCalled();
      expect(mockOctokit.pulls.createReview).not.toHaveBeenCalled();
    });

    it('report mode publishes completed checks from the findings file without rerunning skills', async () => {
      const finding = createFinding();
      const report = createSkillReport({ findings: [finding] });
      const findingsFile = writeFindingsArtifact([report], [
        {
          triggerName: 'test-skill',
          skillName: 'test-skill',
          report,
        },
      ]);

      try {
        await runPRWorkflow(
          mockOctokit,
          createDefaultInputs({ mode: 'report', findingsFile }),
          'pull_request',
          EVENT_PAYLOAD_PATH,
          FIXTURES_DIR
        );
      } finally {
        rmSync(dirname(findingsFile), { recursive: true, force: true });
      }

      expect(mockRunSkillTask).not.toHaveBeenCalled();
      expect(mockOctokit.checks.update).toHaveBeenCalledTimes(2);
      expect(mockOctokit.checks.update).toHaveBeenCalledWith(
        expect.objectContaining({
          check_run_id: 1,
          details_url: 'https://example.com/check/1',
        })
      );
      expect(mockOctokit.checks.update).toHaveBeenCalledWith(
        expect.objectContaining({
          check_run_id: 2,
          details_url: 'https://example.com/check/2',
        })
      );
      expect(mockOctokit.checks.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'warden: test-skill',
          status: 'completed',
        })
      );
      expect(mockOctokit.checks.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'warden',
          status: 'completed',
        })
      );
      expect(mockOctokit.pulls.createReview).toHaveBeenCalledWith(
        expect.objectContaining({
          owner: 'test-owner',
          repo: 'test-repo',
          pull_number: 123,
          commit_id: PR_HEAD_SHA,
        })
      );
    });

    it('report mode renders checks and reviews from report-step inputs', async () => {
      const report = createSkillReport({
        findings: [
          createFinding({
            id: 'finding-1',
            severity: 'high',
            location: { path: 'src/test.ts', startLine: 10 },
          }),
          createFinding({
            id: 'finding-2',
            severity: 'high',
            location: { path: 'src/test.ts', startLine: 11 },
          }),
        ],
      });
      const findingsFile = writeFindingsArtifact([report], [
        {
          triggerName: 'test-skill',
          skillName: 'test-skill',
          report,
        },
      ]);

      try {
        await runPRWorkflow(
          mockOctokit,
          createDefaultInputs({
            mode: 'report',
            findingsFile,
            failOn: 'high',
            reportOn: 'high',
            failCheck: false,
            maxFindings: 1,
            requestChanges: true,
          }),
          'pull_request',
          EVENT_PAYLOAD_PATH,
          FIXTURES_DIR
        );
      } finally {
        rmSync(dirname(findingsFile), { recursive: true, force: true });
      }

      const skillCheck = vi.mocked(mockOctokit.checks.create).mock.calls.find(([payload]) =>
        payload?.name === 'warden: test-skill'
      )?.[0];
      expect(skillCheck).toMatchObject({
        conclusion: 'neutral',
      });

      const review = vi.mocked(mockOctokit.pulls.createReview).mock.calls[0]?.[0];
      expect(review).toMatchObject({
        event: 'REQUEST_CHANGES',
      });
      expect(review?.comments).toHaveLength(1);
      expect(review?.comments?.[0]).toMatchObject({
        line: 10,
      });
    }, 60_000);

    it('report mode joins findings by configured skill name when the report skill differs', async () => {
      const finding = createFinding();
      const report = createSkillReport({
        skill: 'frontmatter-skill',
        findings: [finding],
      });
      const findingsFile = writeFindingsArtifact([report], [
        {
          triggerName: 'test-skill',
          skillName: 'test-skill',
          report,
        },
      ]);

      try {
        await runPRWorkflow(
          mockOctokit,
          createDefaultInputs({ mode: 'report', findingsFile }),
          'pull_request',
          EVENT_PAYLOAD_PATH,
          FIXTURES_DIR
        );
      } finally {
        rmSync(dirname(findingsFile), { recursive: true, force: true });
      }

      expect(mockRunSkillTask).not.toHaveBeenCalled();
      expect(mockOctokit.checks.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'warden: test-skill',
          status: 'completed',
        })
      );
      expect(mockOctokit.pulls.createReview).toHaveBeenCalledWith(
        expect.objectContaining({
          pull_number: 123,
          commit_id: PR_HEAD_SHA,
        })
      );
      expect(mockSetFailed).not.toHaveBeenCalledWith(
        expect.stringContaining('Findings file has no result')
      );
    });

    it('report mode fails when current config would drop analyze results', async () => {
      const report = createSkillReport({ findings: [createFinding()] });
      const findingsFile = writeFindingsArtifact([report], [
        {
          triggerName: 'test-skill',
          skillName: 'test-skill',
          report,
        },
      ]);

      try {
        await expect(
          runPRWorkflow(
            mockOctokit,
            createDefaultInputs({ mode: 'report', findingsFile }),
            'pull_request',
            EVENT_PAYLOAD_PATH,
            NO_MATCH_FIXTURES_DIR
          )
        ).rejects.toThrow('do not match current config');
      } finally {
        rmSync(dirname(findingsFile), { recursive: true, force: true });
      }

      expect(mockRunSkillTask).not.toHaveBeenCalled();
      expect(mockOctokit.checks.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'warden',
          status: 'completed',
          conclusion: 'failure',
          output: expect.objectContaining({
            title: 'Warden failed',
            summary: expect.stringContaining('do not match current config'),
          }),
        })
      );
      expect(mockOctokit.checks.create).not.toHaveBeenCalledWith(
        expect.objectContaining({
          conclusion: 'neutral',
          output: expect.objectContaining({
            title: 'No triggers matched',
          }),
        })
      );
    });

    it('report mode replays duplicate skill trigger results by trigger identity', async () => {
      const highFinding = createFinding({ id: 'high-finding', severity: 'high' });
      const lowFinding = createFinding({ id: 'low-finding', severity: 'low' });
      const highReport = createSkillReport({
        summary: 'High report',
        findings: [highFinding],
      });
      const lowReport = createSkillReport({
        summary: 'Low report',
        findings: [lowFinding],
      });
      const findingsFile = writeFindingsArtifact([highReport, lowReport], [
        {
          triggerId: duplicateTriggerId('high'),
          triggerName: 'test-skill',
          skillName: 'test-skill',
          report: highReport,
        },
        {
          triggerId: duplicateTriggerId('low'),
          triggerName: 'test-skill',
          skillName: 'test-skill',
          report: lowReport,
        },
      ]);

      try {
        await runPRWorkflow(
          mockOctokit,
          createDefaultInputs({ mode: 'report', findingsFile }),
          'pull_request',
          EVENT_PAYLOAD_PATH,
          DUPLICATE_TRIGGER_FIXTURES_DIR
        );
      } finally {
        rmSync(dirname(findingsFile), { recursive: true, force: true });
      }

      expect(mockRunSkillTask).not.toHaveBeenCalled();
      expect(mockOctokit.checks.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'warden: test-skill',
          output: expect.objectContaining({
            summary: expect.stringContaining('High report'),
          }),
        })
      );
      expect(mockOctokit.checks.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'warden: test-skill',
          output: expect.objectContaining({
            summary: expect.stringContaining('Low report'),
          }),
        })
      );
    });

    it('report mode rejects legacy duplicate skill trigger replay keys', async () => {
      const highReport = createSkillReport({ summary: 'High report' });
      const lowReport = createSkillReport({ summary: 'Low report' });
      const findingsFile = writeFindingsArtifact([highReport, lowReport], [
        {
          triggerName: 'test-skill',
          skillName: 'test-skill',
          report: highReport,
        },
        {
          triggerName: 'test-skill',
          skillName: 'test-skill',
          report: lowReport,
        },
      ]);

      try {
        await expect(
          runPRWorkflow(
            mockOctokit,
            createDefaultInputs({ mode: 'report', findingsFile }),
            'pull_request',
            EVENT_PAYLOAD_PATH,
            DUPLICATE_TRIGGER_FIXTURES_DIR
          )
        ).rejects.toThrow('ambiguous duplicate trigger result');
      } finally {
        rmSync(dirname(findingsFile), { recursive: true, force: true });
      }

      expect(mockRunSkillTask).not.toHaveBeenCalled();
      expect(mockOctokit.checks.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'warden',
          conclusion: 'failure',
          output: expect.objectContaining({
            summary: expect.stringContaining('ambiguous duplicate trigger result'),
          }),
        })
      );
    });

    it('report mode rejects a legacy fallback join when 2+ current triggers share a name and skill', async () => {
      // Regression: only ONE artifact row lacks triggerId here, so the old
      // ambiguity check (which only looked for 2+ artifact rows or 2+
      // triggers sharing a triggerId) saw nothing ambiguous and would have
      // silently bound this row to whichever trigger asked for it first —
      // even though two current triggers share this row's fallback
      // name+skill key and either could legitimately claim it.
      const highFinding = createFinding({ id: 'high-finding', severity: 'high' });
      const lowFinding = createFinding({ id: 'low-finding', severity: 'low' });
      const highReport = createSkillReport({ summary: 'High report', findings: [highFinding] });
      const lowReport = createSkillReport({ summary: 'Low report', findings: [lowFinding] });
      const findingsFile = writeFindingsArtifact([highReport, lowReport], [
        {
          triggerId: duplicateTriggerId('high'),
          triggerName: 'test-skill',
          skillName: 'test-skill',
          report: highReport,
        },
        {
          // No triggerId: only this row needs the legacy name+skill fallback.
          triggerName: 'test-skill',
          skillName: 'test-skill',
          report: lowReport,
        },
      ]);

      try {
        await expect(
          runPRWorkflow(
            mockOctokit,
            createDefaultInputs({ mode: 'report', findingsFile }),
            'pull_request',
            EVENT_PAYLOAD_PATH,
            DUPLICATE_TRIGGER_FIXTURES_DIR
          )
        ).rejects.toThrow('legacy name/skill fallback is ambiguous');
      } finally {
        rmSync(dirname(findingsFile), { recursive: true, force: true });
      }
    });

    it('report mode fails GitHub check write errors without creating in-progress checks', async () => {
      const report = createSkillReport({ findings: [createFinding()] });
      const findingsFile = writeFindingsArtifact([report], [
        {
          triggerName: 'test-skill',
          skillName: 'test-skill',
          report,
        },
      ]);
      vi.mocked(mockOctokit.checks.create).mockRejectedValueOnce(new Error('Bad credentials'));

      try {
        await expect(
          runPRWorkflow(
            mockOctokit,
            createDefaultInputs({ mode: 'report', findingsFile }),
            'pull_request',
            EVENT_PAYLOAD_PATH,
            FIXTURES_DIR
          )
        ).rejects.toThrow('Bad credentials');
      } finally {
        rmSync(dirname(findingsFile), { recursive: true, force: true });
      }

      expect(mockOctokit.checks.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'warden: test-skill',
          status: 'completed',
        })
      );
      expect(mockOctokit.checks.create).not.toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'in_progress',
        })
      );
      expect(mockOctokit.checks.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'warden',
          status: 'completed',
          conclusion: 'failure',
          output: expect.objectContaining({
            title: 'Warden failed',
            summary: expect.stringContaining('Bad credentials'),
          }),
        })
      );
      expect(mockOctokit.checks.update).toHaveBeenCalledOnce();
      expect(mockOctokit.checks.update).toHaveBeenCalledWith(
        expect.objectContaining({
          check_run_id: 1,
          details_url: 'https://example.com/check/1',
        })
      );
    });

    it('report mode creates a failed core check when a skipped check write fails', async () => {
      const report = createSkillReport({
        skill: 'run-skill',
        findings: [createFinding()],
      });
      const findingsFile = writeFindingsArtifact([report], [
        {
          triggerName: 'run-skill',
          skillName: 'run-skill',
          report,
        },
      ]);
      vi.mocked(mockOctokit.checks.create).mockRejectedValueOnce(
        new Error('Skipped check credentials failed')
      );

      try {
        await expect(
          runPRWorkflow(
            mockOctokit,
            createDefaultInputs({ mode: 'report', findingsFile }),
            'pull_request',
            EVENT_PAYLOAD_PATH,
            PARTIAL_MATCH_FIXTURES_DIR
          )
        ).rejects.toThrow('Skipped check credentials failed');
      } finally {
        rmSync(dirname(findingsFile), { recursive: true, force: true });
      }

      expect(mockRunSkillTask).not.toHaveBeenCalled();
      expect(mockOctokit.checks.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'warden: skipped-skill',
          status: 'completed',
        })
      );
      expect(mockOctokit.checks.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'warden',
          status: 'completed',
          conclusion: 'failure',
          output: expect.objectContaining({
            title: 'Warden failed',
            summary: expect.stringContaining('Skipped check credentials failed'),
          }),
        })
      );
      expect(mockOctokit.checks.create).not.toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'warden: run-skill',
        })
      );
    });

    it('report mode publishes failed checks for analyze-phase trigger errors', async () => {
      const findingsFile = writeFindingsArtifact([], [
        {
          triggerName: 'test-skill',
          skillName: 'test-skill',
          error: new Error('Analyze failed'),
        },
      ]);

      try {
        await expect(
          runPRWorkflow(
            mockOctokit,
            createDefaultInputs({ mode: 'report', findingsFile }),
            'pull_request',
            EVENT_PAYLOAD_PATH,
            FIXTURES_DIR
          )
        ).rejects.toThrow('All 1 trigger(s) failed: test-skill: Analyze failed');
      } finally {
        rmSync(dirname(findingsFile), { recursive: true, force: true });
      }

      expect(mockRunSkillTask).not.toHaveBeenCalled();
      expect(mockOctokit.checks.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'warden: test-skill',
          status: 'completed',
          conclusion: 'failure',
          output: expect.objectContaining({
            summary: expect.stringContaining('Analyze failed'),
          }),
        })
      );
      expect(mockOctokit.checks.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'warden',
          status: 'completed',
          conclusion: 'failure',
        })
      );
    });

    it.each([
      {
        name: 'repository',
        expected: 'Findings file is for other/repo',
        mutate: (output: ReturnType<typeof buildFindingsOutput>) => {
          output.repository = {
            owner: 'other',
            name: 'repo',
            fullName: 'other/repo',
          };
        },
      },
      {
        name: 'event',
        expected: 'Findings file event schedule does not match pull_request',
        mutate: (output: ReturnType<typeof buildFindingsOutput>) => {
          output.event = 'schedule';
        },
      },
      {
        name: 'missing pull request metadata',
        expected: 'Findings file is missing pull request metadata',
        mutate: (output: ReturnType<typeof buildFindingsOutput>) => {
          delete output.pullRequest;
        },
      },
      {
        name: 'pull request number',
        expected: 'Findings file is for PR #456',
        mutate: (output: ReturnType<typeof buildFindingsOutput>) => {
          output.pullRequest!.number = 456;
        },
      },
      {
        name: 'head SHA',
        expected: 'Findings file head SHA stale-sha',
        mutate: (output: ReturnType<typeof buildFindingsOutput>) => {
          output.pullRequest!.headSha = 'stale-sha';
        },
      },
    ])('report mode rejects findings files with mismatched $name', async ({ expected, mutate }) => {
      const report = createSkillReport({ findings: [createFinding()] });
      const findingsFile = writeFindingsArtifact(
        [report],
        [
          {
            triggerName: 'test-skill',
            skillName: 'test-skill',
            report,
          },
        ],
        mutate
      );

      try {
        await expect(
          runPRWorkflow(
            mockOctokit,
            createDefaultInputs({ mode: 'report', findingsFile }),
            'pull_request',
            EVENT_PAYLOAD_PATH,
            FIXTURES_DIR
          )
        ).rejects.toThrow('setFailed');
      } finally {
        rmSync(dirname(findingsFile), { recursive: true, force: true });
      }

      expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining(expected));
      expect(mockRunSkillTask).not.toHaveBeenCalled();
      expect(mockOctokit.checks.create).not.toHaveBeenCalled();
      expect(mockOctokit.pulls.createReview).not.toHaveBeenCalled();
    });

    it('report mode creates a failed core check when review posting fails', async () => {
      const report = createSkillReport({ findings: [createFinding()] });
      const findingsFile = writeFindingsArtifact([report], [
        {
          triggerName: 'test-skill',
          skillName: 'test-skill',
          report,
        },
      ]);
      vi.mocked(mockOctokit.pulls.createReview).mockRejectedValueOnce(
        new Error('Bad review credentials')
      );

      try {
        await expect(
          runPRWorkflow(
            mockOctokit,
            createDefaultInputs({ mode: 'report', findingsFile }),
            'pull_request',
            EVENT_PAYLOAD_PATH,
            FIXTURES_DIR
          )
        ).rejects.toThrow('Bad review credentials');
      } finally {
        rmSync(dirname(findingsFile), { recursive: true, force: true });
      }

      expect(mockOctokit.checks.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'warden',
          status: 'completed',
          conclusion: 'failure',
          output: expect.objectContaining({
            title: 'Warden failed',
            summary: expect.stringContaining('Bad review credentials'),
          }),
        })
      );
    });

    it('report mode creates a failed core check when stale comment resolution fails', async () => {
      const report = createSkillReport({ findings: [createFinding()] });
      const findingsFile = writeFindingsArtifact([report], [
        {
          triggerName: 'test-skill',
          skillName: 'test-skill',
          report,
        },
      ]);

      mockFetchExistingComments.mockResolvedValue([
        createExistingWardenComment({
          title: 'Old finding',
          description: 'Old description',
          contentHash: 'stale-hash',
        }),
      ]);
      vi.mocked(mockOctokit.graphql).mockRejectedValueOnce(
        new Error('Resource not accessible by integration')
      );

      try {
        await expect(
          runPRWorkflow(
            mockOctokit,
            createDefaultInputs({ mode: 'report', findingsFile }),
            'pull_request',
            EVENT_PAYLOAD_PATH,
            FIXTURES_DIR
          )
        ).rejects.toThrow('Failed to resolve stale comments');
      } finally {
        rmSync(dirname(findingsFile), { recursive: true, force: true });
      }

      expect(mockOctokit.checks.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'warden',
          status: 'completed',
          conclusion: 'failure',
          output: expect.objectContaining({
            title: 'Warden failed',
            summary: expect.stringContaining('Failed to resolve stale comments'),
          }),
        })
      );
    });

    it('report mode keeps comments on carried-forward hunks open and records the baseline', async () => {
      const report = createSkillReport({
        incremental: {
          externalId: 'warden-incremental:v1:abc',
          baselineSha: PREVIOUS_HEAD_SHA,
          carriedRanges: [{ path: 'src/test.ts', startLine: 8, endLine: 12 }],
          complete: true,
        },
      });
      const findingsFile = writeFindingsArtifact([report], [
        {
          triggerName: 'test-skill',
          skillName: 'test-skill',
          report,
        },
      ]);
      mockFetchExistingComments.mockResolvedValue([
        createExistingWardenComment({ skills: ['test-skill'], contentHash: 'carried-hash' }),
      ]);

      try {
        await runPRWorkflow(
          mockOctokit,
          createDefaultInputs({ mode: 'report', findingsFile }),
          'pull_request',
          EVENT_PAYLOAD_PATH,
          FIXTURES_DIR
        );
      } finally {
        rmSync(dirname(findingsFile), { recursive: true, force: true });
      }

      expect(mockOctokit.graphql).not.toHaveBeenCalledWith(
        expect.stringContaining('resolveReviewThread'),
        expect.anything()
      );
      expect(evaluateFixAttempts).not.toHaveBeenCalled();
      const skillCheck = vi.mocked(mockOctokit.checks.create).mock.calls
        .map(([args]) => args)
        .find((args) => args?.name === 'warden: test-skill');
      expect(skillCheck?.external_id).toBeUndefined();
      expect(mockOctokit.checks.update).toHaveBeenCalledWith(
        expect.objectContaining({ external_id: 'warden-incremental:v1:abc@base123sha456' })
      );
    });

    it('report mode logs why an incomplete replayed run is no baseline', async () => {
      // Regression: a run that skipped one oversized file returned without a log line.
      const report = createSkillReport({
        skippedFiles: [{ filename: 'src/big.ts', reason: 'limit:file_lines' }],
        incremental: {
          externalId: 'warden-incremental:v1:abc',
          carriedRanges: [],
          complete: false,
          incompleteReason: 'file_skipped',
        },
      });
      const findingsFile = writeFindingsArtifact([report], [
        { triggerName: 'test-skill', skillName: 'test-skill', report },
      ]);
      const info = vi.spyOn(Sentry.logger, 'info');

      try {
        await runPRWorkflow(
          mockOctokit,
          createDefaultInputs({ mode: 'report', findingsFile }),
          'pull_request',
          EVENT_PAYLOAD_PATH,
          FIXTURES_DIR
        );
      } finally {
        rmSync(dirname(findingsFile), { recursive: true, force: true });
      }

      expect(mockOctokit.checks.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ external_id: expect.anything() })
      );
      expect(info).toHaveBeenCalledWith('Incremental review', expect.objectContaining({
        'warden.trigger.name': 'test-skill',
        'warden.incremental.outcome': 'not_saved',
        'warden.incremental.reason': 'file_skipped',
      }));
      info.mockRestore();
    });

    it('report mode saves a partial baseline that names the files it left out', async () => {
      const report = createSkillReport({
        skippedFiles: [{ filename: 'src/big.ts', reason: 'limit:file_lines' }],
        incremental: {
          externalId: 'warden-incremental:v1:abc',
          carriedRanges: [],
          complete: true,
          uncoveredFiles: ['src/big.ts'],
        },
      });
      const findingsFile = writeFindingsArtifact([report], [
        { triggerName: 'test-skill', skillName: 'test-skill', report },
      ]);
      const info = vi.spyOn(Sentry.logger, 'info');

      try {
        await runPRWorkflow(
          mockOctokit,
          createDefaultInputs({ mode: 'report', findingsFile }),
          'pull_request',
          EVENT_PAYLOAD_PATH,
          FIXTURES_DIR
        );
      } finally {
        rmSync(dirname(findingsFile), { recursive: true, force: true });
      }

      const marked = vi.mocked(mockOctokit.checks.update).mock.calls
        .map(([args]) => args)
        .find((args) => args?.external_id === 'warden-incremental:v1:abc@base123sha456');
      expect(readUncoveredMarker(marked?.output?.text)).toEqual(new Set(['src/big.ts']));
      expect(info).toHaveBeenCalledWith('Incremental review', expect.objectContaining({
        'warden.incremental.outcome': 'saved',
        'warden.incremental.uncovered_file_count': 1,
      }));
      info.mockRestore();
    });

    it('report mode logs a saved baseline', async () => {
      const report = createSkillReport({
        incremental: { externalId: 'warden-incremental:v1:abc', carriedRanges: [], complete: true },
      });
      const findingsFile = writeFindingsArtifact([report], [
        { triggerName: 'test-skill', skillName: 'test-skill', report },
      ]);
      const info = vi.spyOn(Sentry.logger, 'info');

      try {
        await runPRWorkflow(
          mockOctokit,
          createDefaultInputs({ mode: 'report', findingsFile }),
          'pull_request',
          EVENT_PAYLOAD_PATH,
          FIXTURES_DIR
        );
      } finally {
        rmSync(dirname(findingsFile), { recursive: true, force: true });
      }

      expect(info).toHaveBeenCalledWith('Incremental review', expect.objectContaining({
        'warden.incremental.outcome': 'saved',
      }));
      info.mockRestore();
    });

    it('report mode records the gate scope of a replayed push-scoped run', async () => {
      // The gate skipped hunks, so this run is no incremental baseline, but the next push can start from it.
      const report = createSkillReport({
        hunkGate: { skippedHunks: 4, pushScoped: true },
        gateScope: { marker: 'warden-scope:v1:abc', complete: true },
      });
      const findingsFile = writeFindingsArtifact([report], [
        { triggerName: 'test-skill', skillName: 'test-skill', report },
      ]);

      try {
        await runPRWorkflow(
          mockOctokit,
          createDefaultInputs({ mode: 'report', findingsFile }),
          'pull_request',
          EVENT_PAYLOAD_PATH,
          FIXTURES_DIR
        );
      } finally {
        rmSync(dirname(findingsFile), { recursive: true, force: true });
      }

      expect(mockOctokit.checks.update).toHaveBeenCalledWith(
        expect.objectContaining({ external_id: 'warden-scope:v1:abc@base123sha456' })
      );
    });

    it('report mode records no baseline when review posting fails', async () => {
      const report = createSkillReport({
        findings: [createFinding()],
        incremental: { externalId: 'warden-incremental:v1:abc', carriedRanges: [], complete: true },
      });
      const findingsFile = writeFindingsArtifact([report], [
        { triggerName: 'test-skill', skillName: 'test-skill', report },
      ]);
      vi.mocked(mockOctokit.pulls.createReview).mockRejectedValueOnce(new Error('Bad review credentials'));

      try {
        await expect(
          runPRWorkflow(
            mockOctokit,
            createDefaultInputs({ mode: 'report', findingsFile }),
            'pull_request',
            EVENT_PAYLOAD_PATH,
            FIXTURES_DIR
          )
        ).rejects.toThrow('Bad review credentials');
      } finally {
        rmSync(dirname(findingsFile), { recursive: true, force: true });
      }

      for (const write of [mockOctokit.checks.create, mockOctokit.checks.update]) {
        expect(write).not.toHaveBeenCalledWith(expect.objectContaining({ external_id: expect.anything() }));
      }
    });

    it('report mode fails no-trigger cleanup write errors', async () => {
      const findingsFile = writeFindingsArtifact([], []);
      mockFetchExistingComments.mockResolvedValue([
        createExistingWardenComment({
          title: 'Old finding',
          description: 'Old description',
          contentHash: 'stale-hash',
        }),
      ]);
      vi.mocked(mockOctokit.graphql).mockRejectedValueOnce(
        new Error('Resource not accessible by integration')
      );

      try {
        await expect(
          runPRWorkflow(
            mockOctokit,
            createDefaultInputs({ mode: 'report', findingsFile }),
            'pull_request',
            EVENT_PAYLOAD_PATH,
            NO_MATCH_FIXTURES_DIR
          )
        ).rejects.toThrow('Failed to resolve stale comments');
      } finally {
        rmSync(dirname(findingsFile), { recursive: true, force: true });
      }

      expect(mockRunSkillTask).not.toHaveBeenCalled();
      expect(mockOctokit.checks.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'warden',
          status: 'completed',
          conclusion: 'failure',
          output: expect.objectContaining({
            title: 'Warden failed',
            summary: expect.stringContaining('Failed to resolve stale comments'),
          }),
        })
      );
      expect(mockOctokit.checks.create).not.toHaveBeenCalledWith(
        expect.objectContaining({
          conclusion: 'neutral',
          output: expect.objectContaining({
            title: 'No triggers matched',
          }),
        })
      );
    });

    it('report mode fails duplicate comment write failures', async () => {
      const finding = createFinding();
      const report = createSkillReport({ findings: [finding] });
      const existingComment = createExistingWardenComment({
        findingId: finding.id,
      });
      const findingsFile = writeFindingsArtifact([report], [
        {
          triggerName: 'test-skill',
          skillName: 'test-skill',
          report,
        },
      ]);

      mockFetchExistingComments.mockResolvedValue([existingComment]);
      mockDeduplicateFindings.mockResolvedValue({
        newFindings: [],
        duplicateActions: [
          {
            type: 'update_warden',
            originalFindingId: finding.id,
            finding,
            existingComment,
            matchType: 'hash',
          },
        ],
      });
      mockProcessDuplicateActions.mockResolvedValue({
        updated: 0,
        reacted: 0,
        skipped: 0,
        failed: 1,
      });

      try {
        await expect(
          runPRWorkflow(
            mockOctokit,
            createDefaultInputs({ mode: 'report', findingsFile }),
            'pull_request',
            EVENT_PAYLOAD_PATH,
            FIXTURES_DIR
          )
        ).rejects.toThrow('Failed to process 1 duplicate actions');
      } finally {
        rmSync(dirname(findingsFile), { recursive: true, force: true });
      }

      expect(mockOctokit.checks.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'warden',
          status: 'completed',
          conclusion: 'failure',
        })
      );
    });
  });

  describe('review posting integration', () => {
    it('posts review with findings to GitHub', async () => {
      const finding = createFinding();
      const report = createSkillReport({ findings: [finding] });

      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report });

      await runPRWorkflow(mockOctokit, createDefaultInputs(), 'pull_request', EVENT_PAYLOAD_PATH, FIXTURES_DIR);

      // Verify review was posted to GitHub
      const createReview = vi.mocked(mockOctokit.pulls.createReview);
      expect(createReview).toHaveBeenCalledWith(
        expect.objectContaining({
          owner: 'test-owner',
          repo: 'test-repo',
          pull_number: 123,
          commit_id: 'abc123def456',
          event: 'COMMENT',
          comments: expect.arrayContaining([
            expect.objectContaining({
              path: 'src/test.ts',
              line: 10,
            }),
          ]),
        })
      );
    });

    it('does not publish review feedback when the PR head has advanced', async () => {
      const finding = createFinding();
      const report = createSkillReport({ findings: [finding] });
      vi.mocked(mockOctokit.pulls.get).mockResolvedValueOnce(createGetPullResponse('new-head-sha'));
      vi.mocked(mockOctokit.pulls.listReviews).mockResolvedValue({
        data: [{ id: 42, state: 'CHANGES_REQUESTED', user: { login: 'warden[bot]' } }],
      } as ListReviewsResponse);

      mockFetchExistingComments.mockResolvedValue([createExistingWardenComment()]);
      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report });

      await runPRWorkflow(mockOctokit, createDefaultInputs(), 'pull_request', EVENT_PAYLOAD_PATH, FIXTURES_DIR);

      expect(mockOctokit.pulls.get).toHaveBeenCalledWith({
        owner: 'test-owner',
        repo: 'test-repo',
        pull_number: 123,
      });
      expect(mockOctokit.pulls.createReview).not.toHaveBeenCalled();
      expect(mockOctokit.pulls.dismissReview).not.toHaveBeenCalled();
      expect(mockFetchExistingComments).not.toHaveBeenCalled();
      expect(mockEvaluateFixAttempts).not.toHaveBeenCalled();
      expect(mockOctokit.checks.update).toHaveBeenCalledWith(
        expect.objectContaining({
          conclusion: 'neutral',
          output: expect.objectContaining({
            title: '1 issue',
          }),
        })
      );
    });

    it('stops review feedback if the PR head advances before posting', async () => {
      // The gate memoizes head checks briefly; advance the clock past the TTL
      // inside the comment fetch so the pre-post check re-verifies the head.
      let now = 1_750_000_000_000;
      const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        const finding = createFinding();
        const report = createSkillReport({ findings: [finding] });
        vi.mocked(mockOctokit.pulls.get)
          .mockResolvedValueOnce(createGetPullResponse(PR_HEAD_SHA))
          .mockResolvedValueOnce(createGetPullResponse('new-head-sha'));

        mockFetchExistingComments.mockImplementation(async () => {
          now += 60_000;
          return [createExistingWardenComment()];
        });
        mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report });

        await runPRWorkflow(mockOctokit, createDefaultInputs(), 'pull_request', EVENT_PAYLOAD_PATH, FIXTURES_DIR);

        expect(mockOctokit.pulls.get).toHaveBeenCalledTimes(2);
        expect(mockFetchExistingComments).toHaveBeenCalled();
        expect(mockOctokit.pulls.createReview).not.toHaveBeenCalled();
        expect(mockEvaluateFixAttempts).not.toHaveBeenCalled();
        expect(mockOctokit.pulls.dismissReview).not.toHaveBeenCalled();
        const [, , observations] = mockWriteFindingsOutput.mock.calls[0]!;
        expect(observations).toEqual([
          expect.objectContaining({
            outcome: 'skipped',
            finding,
            skill: 'test-skill',
            skippedReason: 'pull_request_changed',
          }),
        ]);
      } finally {
        dateNowSpy.mockRestore();
      }
    });

    it('stops stale resolution and dismissal if the PR head advances after posting', async () => {
      // Advance the clock past the gate TTL inside the review post so the
      // resolve phase re-verifies the head and sees it advanced.
      let now = 1_750_000_000_000;
      const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        const finding = createFinding();
        const report = createSkillReport({ findings: [finding] });
        vi.mocked(mockOctokit.pulls.get)
          .mockResolvedValueOnce(createGetPullResponse(PR_HEAD_SHA))
          .mockResolvedValue(createGetPullResponse('new-head-sha'));
        vi.mocked(mockOctokit.pulls.listReviews).mockResolvedValue({
          data: [{ id: 42, state: 'CHANGES_REQUESTED', user: { login: 'warden[bot]' } }],
        } as ListReviewsResponse);
        vi.mocked(mockOctokit.pulls.createReview).mockImplementation(async () => {
          now += 60_000;
          return { data: {} } as never;
        });

        mockFetchExistingComments.mockResolvedValue([createExistingWardenComment()]);
        mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report });

        await runPRWorkflow(mockOctokit, createDefaultInputs({ failOn: 'high' }), 'pull_request', EVENT_PAYLOAD_PATH, FIXTURES_DIR);

        expect(mockOctokit.pulls.createReview).toHaveBeenCalledTimes(1);
        expect(mockEvaluateFixAttempts).not.toHaveBeenCalled();
        expect(mockOctokit.pulls.dismissReview).not.toHaveBeenCalled();
      } finally {
        dateNowSpy.mockRestore();
      }
    });

    it('fails the run when a blocking review is skipped because the head cannot be verified', async () => {
      const finding = createFinding();
      const report = createSkillReport({ findings: [finding] });
      vi.mocked(mockOctokit.pulls.get).mockRejectedValue(new Error('GitHub is unavailable'));

      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report });

      await expect(
        runPRWorkflow(
          mockOctokit,
          createDefaultInputs({ failOn: 'high', requestChanges: true }),
          'pull_request', EVENT_PAYLOAD_PATH, FIXTURES_DIR
        )
      ).rejects.toThrow('Could not verify the PR head; blocking review was not posted');

      expect(mockOctokit.pulls.createReview).not.toHaveBeenCalled();
    });

    it('does not fail an unverifiable run when the blocking review would not have been posted', async () => {
      // reportOn stricter than failOn: the render result is REQUEST_CHANGES but
      // the poster would never post it (no reportable findings), so an
      // unverifiable head must not fail the run.
      const finding = createFinding({ severity: 'medium' });
      const report = createSkillReport({ findings: [finding] });
      vi.mocked(mockOctokit.pulls.get).mockRejectedValue(new Error('GitHub is unavailable'));

      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report });

      await runPRWorkflow(
        mockOctokit,
        createDefaultInputs({ failOn: 'medium', reportOn: 'high', requestChanges: true }),
        'pull_request', EVENT_PAYLOAD_PATH, FIXTURES_DIR
      );

      expect(mockOctokit.pulls.createReview).not.toHaveBeenCalled();
      expect(mockSetFailed).not.toHaveBeenCalled();
    });

    it('keeps findings in checks when inline review comments cannot resolve', async () => {
      const finding = createFinding();
      const report = createSkillReport({ findings: [finding] });
      vi.mocked(mockOctokit.pulls.createReview).mockRejectedValueOnce(
        new Error('Validation Failed: pull_request_review_thread.line does not form part of the diff')
      );

      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report });

      await runPRWorkflow(mockOctokit, createDefaultInputs(), 'pull_request', EVENT_PAYLOAD_PATH, FIXTURES_DIR);

      expect(mockOctokit.pulls.createReview).toHaveBeenCalledTimes(1);
      expect(mockOctokit.checks.update).toHaveBeenCalledWith(
        expect.objectContaining({
          output: expect.objectContaining({
            summary: expect.stringContaining('Test Finding'),
          }),
        })
      );
    });

    it('does not post review when no findings', async () => {
      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report: createSkillReport({ findings: [] }) });

      await runPRWorkflow(mockOctokit, createDefaultInputs(), 'pull_request', EVENT_PAYLOAD_PATH, FIXTURES_DIR);

      const createReview = vi.mocked(mockOctokit.pulls.createReview);
      expect(createReview).not.toHaveBeenCalled();
    });

    it('skips duplicate findings from existing comments', async () => {
      const finding = createFinding();
      const report = createSkillReport({ findings: [finding] });

      // Existing comments that will be checked for duplicates
      mockFetchExistingComments.mockResolvedValue([
        {
          id: 1,
          body: 'Same issue',
          path: 'src/test.ts',
          line: 10,
          isWarden: true,
          title: 'Test Finding',
          description: 'This is a test finding',
          contentHash: 'abc123',
        },
      ]);

      // Dedup returns empty - finding is a duplicate
      mockDeduplicateFindings.mockResolvedValue({
        newFindings: [],
        duplicateActions: [
          {
            type: 'react_external',
            originalFindingId: finding.id,
            finding,
            existingComment: {
              id: 1,
              body: 'Same issue',
              path: 'src/test.ts',
              line: 10,
              isWarden: true,
              title: 'Test Finding',
              description: 'This is a test finding',
              contentHash: 'abc123',
            },
            matchType: 'hash',
          },
        ],
      });

      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report });

      await runPRWorkflow(mockOctokit, createDefaultInputs(), 'pull_request', EVENT_PAYLOAD_PATH, FIXTURES_DIR);

      // No review posted since all findings were duplicates
      const createReview = vi.mocked(mockOctokit.pulls.createReview);
      expect(createReview).not.toHaveBeenCalled();
    });

    it('normalizes empty auxiliary default before review deduplication', async () => {
      const finding = createFinding();
      const report = createSkillReport({ findings: [finding] });

      mockFetchExistingComments.mockResolvedValue([
        {
          id: 1,
          body: 'Existing issue',
          path: 'src/test.ts',
          line: 10,
          isWarden: true,
          title: 'Different finding',
          description: 'Existing description',
          contentHash: 'abc123',
        },
      ]);
      mockDeduplicateFindings.mockResolvedValue({
        newFindings: [finding],
        duplicateActions: [],
      });
      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report });

      await runPRWorkflow(
        mockOctokit,
        createDefaultInputs(),
        'pull_request',
        EVENT_PAYLOAD_PATH,
        EMPTY_AUXILIARY_MODEL_FIXTURES_DIR
      );

      expect(mockDeduplicateFindings).toHaveBeenCalledWith(
        [finding],
        expect.any(Array),
        expect.objectContaining({
          model: undefined,
        })
      );
    });
  });

  describe('trigger execution', () => {
    it('runs matched trigger and collects report', async () => {
      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report: createSkillReport({ skill: 'test-skill' }) });

      await runPRWorkflow(mockOctokit, createDefaultInputs(), 'pull_request', EVENT_PAYLOAD_PATH, FIXTURES_DIR);

      expect(mockRunSkillTask).toHaveBeenCalledTimes(1);
      const [taskOptions, _callbacks, analysisQueue] = mockRunSkillTask.mock.calls[0]!;
      expect(taskOptions).toEqual(expect.objectContaining({
        name: 'test-skill',
        displayName: 'test-skill',
      }));
      expect(analysisQueue).toBeInstanceOf(AsyncWorkQueue);
    });

    it('writes a live snapshot after the trigger completes, carrying skillExecutionId and skippedTriggers', async () => {
      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report: createSkillReport({ skill: 'test-skill' }) });

      await runPRWorkflow(mockOctokit, createDefaultInputs(), 'pull_request', EVENT_PAYLOAD_PATH, FIXTURES_DIR);

      expect(mockWriteFindingsOutputLive).toHaveBeenCalledTimes(1);
      const [reportsSoFar, , , liveOptions] = mockWriteFindingsOutputLive.mock.calls[0]!;
      expect(reportsSoFar).toHaveLength(1);
      expect(liveOptions?.skillExecutions).toEqual([
        expect.objectContaining({ skillExecutionId: expect.any(String), triggerName: 'test-skill' }),
      ]);
      expect(liveOptions?.skippedTriggers).toEqual([]);
      expect(liveOptions?.configuredSkills).toEqual([{ name: 'test-skill', triggered: true }]);

      // The final write happens after the live write and includes the same enrichment.
      const [, , , finalOptions] = mockWriteFindingsOutput.mock.calls[0]!;
      expect(finalOptions?.skillExecutions).toEqual([
        expect.objectContaining({ skillExecutionId: expect.any(String), triggerName: 'test-skill' }),
      ]);
    });

    it('clears stale findings before the first trigger settles, not lazily on the first live write', async () => {
      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report: createSkillReport({ skill: 'test-skill' }) });

      await runPRWorkflow(mockOctokit, createDefaultInputs(), 'pull_request', EVENT_PAYLOAD_PATH, FIXTURES_DIR);

      expect(mockClearStaleFindingsOutput).toHaveBeenCalledWith(
        FIXTURES_DIR,
        { preservePayload: false }
      );
      expect(mockClearStaleFindingsOutput.mock.invocationCallOrder[0]!)
        .toBeLessThan(mockRunSkillTask.mock.invocationCallOrder[0]!);
    });

    it('computes checkConclusion from confidence-filtered findings, matching what actually posts to the check run', async () => {
      // High severity but low confidence, with minConfidence defaulting to
      // 'medium': the finding is filtered out of the posted check's
      // conclusion, so the real check run succeeds even though failOn:
      // 'high' + failCheck: true would fail on the raw findings.
      const lowConfidenceFinding = createFinding({ severity: 'high', confidence: 'low' });
      mockRunSkillTask.mockResolvedValue({
        name: 'test-trigger',
        report: createSkillReport({ skill: 'test-skill', findings: [lowConfidenceFinding] }),
      });

      await runPRWorkflow(
        mockOctokit,
        createDefaultInputs({ failOn: 'high', failCheck: true }),
        'pull_request',
        EVENT_PAYLOAD_PATH,
        FIXTURES_DIR
      );

      const [, , , finalOptions] = mockWriteFindingsOutput.mock.calls[0]!;
      expect(finalOptions?.skillExecutions).toEqual([
        expect.objectContaining({ checkConclusion: 'success' }),
      ]);
    });

    it('honors the parallel input when dispatching matched triggers', async () => {
      let activeRuns = 0;
      let maxActiveRuns = 0;
      let invocationCount = 0;
      const analysisQueues: (AsyncWorkQueue | undefined)[] = [];
      let resolveFirstRun!: () => void;
      let resolveFirstRunStarted!: () => void;
      const firstRun = new Promise<void>((resolve) => {
        resolveFirstRun = resolve;
      });
      const firstRunStarted = new Promise<void>((resolve) => {
        resolveFirstRunStarted = resolve;
      });

      mockRunSkillTask.mockImplementation(async (taskOptions, _callbacks, analysisQueue) => {
        analysisQueues.push(analysisQueue);
        invocationCount++;
        activeRuns++;
        maxActiveRuns = Math.max(maxActiveRuns, activeRuns);
        try {
          if (invocationCount === 1) {
            resolveFirstRunStarted();
            await firstRun;
          }
          return {
            name: taskOptions.name,
            report: createSkillReport({ skill: taskOptions.displayName ?? taskOptions.name }),
          };
        } finally {
          activeRuns--;
        }
      });

      const workflow = runPRWorkflow(
        mockOctokit,
        createDefaultInputs({
          baseConfigPath: '.warden-org/warden.toml',
          baseSkillRoot: '.warden-org',
          parallel: 1,
        }),
        'pull_request',
        EVENT_PAYLOAD_PATH,
        FIXTURES_DIR
      );

      await firstRunStarted;
      // Let any incorrectly dispatched second trigger reach the mocked runner.
      await new Promise((resolve) => setTimeout(resolve, 0));
      const callsBeforeFirstRunFinished = mockRunSkillTask.mock.calls.length;
      resolveFirstRun();
      await workflow;

      expect(mockRunSkillTask).toHaveBeenCalledTimes(2);
      expect(callsBeforeFirstRunFinished).toBe(1);
      expect(maxActiveRuns).toBe(1);
      expect(analysisQueues).toHaveLength(2);
      expect(analysisQueues[0]).toBeInstanceOf(AsyncWorkQueue);
      expect(analysisQueues[1]).toBe(analysisQueues[0]);
      expect(analysisQueues[0]?.concurrency).toBe(1);
    });

    it('accounts for a trigger the circuit breaker aborted before dispatch, and fails the run since nothing succeeded', async () => {
      // Regression: runPool never dispatches work past an abort, so a second
      // matched trigger left queued when the circuit opens used to vanish
      // from the export entirely, and the all-failed check (which only
      // counted triggers that actually produced an error) could see fewer
      // errors than matched triggers and let a zero-success run succeed.
      mockRunSkillTask.mockImplementation(async (taskOptions) => {
        taskOptions.runnerOptions?.circuitBreaker?.recordFailure('auth_failed', 'provider outage');
        throw new Error('boom');
      });

      await expect(
        runPRWorkflow(
          mockOctokit,
          createDefaultInputs({ parallel: 1 }),
          'pull_request',
          EVENT_PAYLOAD_PATH,
          DUPLICATE_TRIGGER_FIXTURES_DIR
        )
      ).rejects.toThrow(/All 2 trigger\(s\) failed/);

      // Only the first trigger was actually dispatched before the circuit opened.
      expect(mockRunSkillTask).toHaveBeenCalledTimes(1);

      // Both matched triggers must be accounted for: the one that actually
      // ran and errored, and the one the circuit aborted before dispatch —
      // neither should silently vanish from the export.
      const finalOptions = mockWriteFindingsOutput.mock.calls.at(-1)?.[3];
      expect(finalOptions?.skippedTriggers).toEqual([
        expect.objectContaining({ skillName: 'test-skill', reason: 'error' }),
        expect.objectContaining({ skillName: 'test-skill', reason: 'error' }),
      ]);
    });

    it('records trigger failure and updates check before failing', async () => {
      // When all triggers fail, the workflow should still update the check
      // before calling setFailed.
      mockRunSkillTask.mockRejectedValueOnce(new Error('Skill failed'));

      // With only one trigger that fails, handleTriggerErrors will call setFailed.
      // Our mock converts this to a thrown error.
      try {
        await runPRWorkflow(mockOctokit, createDefaultInputs(), 'pull_request', EVENT_PAYLOAD_PATH, FIXTURES_DIR);
        // Should not reach here
        throw new Error('Expected workflow to throw');
      } catch (error) {
        // Either our mocked setFailed threw, or process.exit was called
        expect(error).toBeDefined();
      }

      // Core check should still be updated even when workflow fails
      const updateCheck = vi.mocked(mockOctokit.checks.update);
      expect(updateCheck).toHaveBeenCalledWith(
        expect.objectContaining({
          check_run_id: 2,
          conclusion: 'failure',
          output: expect.objectContaining({
            title: 'Skill execution failed',
            summary: expect.stringContaining('Skill failed'),
          }),
        })
      );
      expect(updateCheck).toHaveBeenCalledWith(
        expect.objectContaining({
          check_run_id: 1,
          conclusion: 'failure',
          output: expect.objectContaining({
            summary: expect.stringContaining('| test-skill | 0 |'),
          }),
        })
      );
    });
  });

  describe('failure conditions', () => {
    it('requires Claude auth when the runtime is Claude', async () => {
      await expect(
        runPRWorkflow(
          mockOctokit,
          createDefaultInputs({ anthropicApiKey: '', oauthToken: '' }),
          'pull_request',
          EVENT_PAYLOAD_PATH,
          RUNTIME_CLAUDE_FIXTURES_DIR
        )
      ).rejects.toThrow('setFailed');

      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining('Authentication not found')
      );
      expect(mockOctokit.checks.create).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'warden: test-skill' })
      );
      expect(mockOctokit.checks.update).toHaveBeenCalledWith(
        expect.objectContaining({
          check_run_id: 2,
          conclusion: 'failure',
          output: expect.objectContaining({
            title: 'Skill execution failed',
            summary: expect.stringContaining('Authentication not found'),
          }),
        })
      );
      expect(mockOctokit.checks.update).toHaveBeenCalledWith(
        expect.objectContaining({
          check_run_id: 1,
          conclusion: 'failure',
          output: expect.objectContaining({
            title: 'Warden failed',
            summary: expect.stringContaining('Authentication not found'),
          }),
        })
      );
      expect(mockRunSkillTask).not.toHaveBeenCalled();
      expect(mockWriteFindingsOutput).toHaveBeenCalledWith(
        [],
        expect.objectContaining({
          repository: expect.objectContaining({ fullName: 'test-owner/test-repo' }),
        }),
        [],
        expect.objectContaining({
          configuredSkills: [{ name: 'test-skill', triggered: true }],
        })
      );
    });

    it('fails when findings exceed fail-on threshold and failCheck is true', async () => {
      const finding = createFinding({ severity: 'high' });
      const report = createSkillReport({ findings: [finding] });

      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report });

      await expect(
        runPRWorkflow(
          mockOctokit,
          createDefaultInputs({ failOn: 'high', failCheck: true }),
          'pull_request',
          EVENT_PAYLOAD_PATH,
          FIXTURES_DIR
        )
      ).rejects.toThrow('setFailed');

      expect(mockSetFailed).toHaveBeenCalledWith(expect.stringContaining('high+ severity'));
    });

    it('does not fail when findings exceed fail-on threshold but failCheck is false', async () => {
      const finding = createFinding({ severity: 'high' });
      const report = createSkillReport({ findings: [finding] });

      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report });

      // Should complete without throwing
      await runPRWorkflow(
        mockOctokit,
        createDefaultInputs({ failOn: 'high', failCheck: false }),
        'pull_request',
        EVENT_PAYLOAD_PATH,
        FIXTURES_DIR
      );

      expect(mockSetFailed).not.toHaveBeenCalled();
    });

    it('does not fail when findings exceed fail-on threshold and failCheck is default (undefined)', async () => {
      const finding = createFinding({ severity: 'high' });
      const report = createSkillReport({ findings: [finding] });

      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report });

      // Should complete without throwing (failCheck defaults to false)
      await runPRWorkflow(
        mockOctokit,
        createDefaultInputs({ failOn: 'high' }),
        'pull_request',
        EVENT_PAYLOAD_PATH,
        FIXTURES_DIR
      );

      expect(mockSetFailed).not.toHaveBeenCalled();
    });

    it('exits cleanly when warden.toml is missing', async () => {
      await runPRWorkflow(
        mockOctokit,
        createDefaultInputs(),
        'pull_request',
        EVENT_PAYLOAD_PATH,
        NO_CONFIG_FIXTURES_DIR
      );

      // Should not fail
      expect(mockSetFailed).not.toHaveBeenCalled();
      // Should not run any skills
      expect(mockRunSkillTask).not.toHaveBeenCalled();
      // Should not run cleanup without a config scope
      expect(mockFetchExistingComments).not.toHaveBeenCalled();
      expect(mockOctokit.checks.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'warden',
          head_sha: 'abc123def456',
        })
      );
      expect(mockOctokit.checks.update).toHaveBeenCalledWith(
        expect.objectContaining({
          check_run_id: 1,
          conclusion: 'neutral',
          output: expect.objectContaining({
            title: 'No warden.toml found',
            summary: expect.stringContaining('No warden.toml found. Skipping analysis.'),
          }),
        })
      );
      // Should log a warning
      expect(consoleLogSpy).toHaveBeenCalledWith(
        '::warning::No warden.toml found. Skipping analysis.'
      );
    });

    it('loads the base config when repo warden.toml is missing', async () => {
      mockRunSkillTask.mockResolvedValue({ name: 'org-skill', report: createSkillReport({ skill: 'org-skill' }) });

      await runPRWorkflow(
        mockOctokit,
        createDefaultInputs({
          baseConfigPath: '.warden-org/warden.toml',
          baseSkillRoot: '.warden-org',
        }),
        'pull_request',
        EVENT_PAYLOAD_PATH,
        BASE_ONLY_FIXTURES_DIR
      );

      expect(mockRunSkillTask).toHaveBeenCalledTimes(1);
      const [taskOptions] = mockRunSkillTask.mock.calls[0]!;
      expect(taskOptions.displayName).toBe('org-skill');
    });

    it('merges the base config with the repo config when both exist', async () => {
      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report: createSkillReport() });

      await runPRWorkflow(
        mockOctokit,
        createDefaultInputs({
          baseConfigPath: '.warden-org/warden.toml',
          baseSkillRoot: '.warden-org',
        }),
        'pull_request',
        EVENT_PAYLOAD_PATH,
        FIXTURES_DIR
      );

      expect(mockRunSkillTask).toHaveBeenCalledTimes(2);
      expect(mockRunSkillTask.mock.calls.map(([taskOptions]) => taskOptions.displayName)).toEqual([
        'org-skill',
        'test-skill',
      ]);
    });

    it('fails when an explicit base config is missing', async () => {
      await expect(
        runPRWorkflow(
          mockOctokit,
          createDefaultInputs({ baseConfigPath: '.warden-org/missing.toml' }),
          'pull_request',
          EVENT_PAYLOAD_PATH,
          FIXTURES_DIR
        )
      ).rejects.toThrow('Configuration file not found');
    });

    it('fails when the base config defines local skills without baseSkillRoot', async () => {
      await expect(
        runPRWorkflow(
          mockOctokit,
          createDefaultInputs({ baseConfigPath: '.warden-org/warden.toml' }),
          'pull_request',
          EVENT_PAYLOAD_PATH,
          FIXTURES_DIR
        )
      ).rejects.toThrow(
        'base-skill-root is required when the base config defines local skills'
      );
    });

    it('fails when event payload is unreadable', async () => {
      await expect(
        runPRWorkflow(
          mockOctokit,
          createDefaultInputs(),
          'pull_request',
          '/nonexistent/event.json',
          FIXTURES_DIR
        )
      ).rejects.toThrow('setFailed');
    });
  });

  describe('GitHub check management', () => {
    it('creates and updates core check for PR events', async () => {
      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report: createSkillReport() });

      await runPRWorkflow(mockOctokit, createDefaultInputs(), 'pull_request', EVENT_PAYLOAD_PATH, FIXTURES_DIR);

      const createCheck = vi.mocked(mockOctokit.checks.create);
      const updateCheck = vi.mocked(mockOctokit.checks.update);

      // Core check created at start
      expect(createCheck).toHaveBeenCalledWith(
        expect.objectContaining({
          owner: 'test-owner',
          repo: 'test-repo',
          head_sha: 'abc123def456',
          name: 'warden',
        })
      );

      // Core check updated at end
      expect(updateCheck).toHaveBeenCalled();
    });

    it('creates skill-specific check for each trigger', async () => {
      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report: createSkillReport({ skill: 'test-skill' }) });

      await runPRWorkflow(mockOctokit, createDefaultInputs(), 'pull_request', EVENT_PAYLOAD_PATH, FIXTURES_DIR);

      const createCheck = vi.mocked(mockOctokit.checks.create);

      // Should have created 2 checks: core + skill-specific
      expect(createCheck).toHaveBeenCalledTimes(2);
      expect(createCheck).toHaveBeenCalledWith(
        expect.objectContaining({
          name: expect.stringContaining('test-skill'),
        })
      );
    });

    it('creates and completes the core check when no triggers match', async () => {
      mockFetchExistingComments.mockResolvedValue([]);

      await runPRWorkflow(
        mockOctokit,
        createDefaultInputs(),
        'pull_request',
        EVENT_PAYLOAD_PATH,
        NO_MATCH_FIXTURES_DIR
      );

      const createCheck = vi.mocked(mockOctokit.checks.create);
      const updateCheck = vi.mocked(mockOctokit.checks.update);

      expect(createCheck).toHaveBeenCalledTimes(2);
      expect(createCheck).toHaveBeenCalledWith(
        expect.objectContaining({
          owner: 'test-owner',
          repo: 'test-repo',
          head_sha: 'abc123def456',
          name: 'warden',
        })
      );
      expect(createCheck).toHaveBeenCalledWith(
        expect.objectContaining({
          owner: 'test-owner',
          repo: 'test-repo',
          head_sha: 'abc123def456',
          name: 'warden: test-skill',
        })
      );
      expect(updateCheck).toHaveBeenCalledWith(
        expect.objectContaining({
          check_run_id: 2,
          conclusion: 'neutral',
          output: expect.objectContaining({
            title: 'Skipped',
            summary: expect.stringContaining('Trigger did not run for this event.'),
          }),
        })
      );
      expect(updateCheck).toHaveBeenCalledWith(
        expect.objectContaining({
          check_run_id: 1,
          conclusion: 'neutral',
          output: expect.objectContaining({
            title: 'No triggers matched',
            summary: expect.stringContaining('No triggers matched for this event.'),
          }),
        })
      );
      expect(updateCheck).toHaveBeenCalledWith(
        expect.objectContaining({
          output: expect.objectContaining({
            summary: expect.stringContaining('0 skills analyzed'),
          }),
        })
      );
      expect(mockRunSkillTask).not.toHaveBeenCalled();
    });

    it('creates neutral checks for skipped triggers while running matched triggers', async () => {
      mockRunSkillTask.mockResolvedValue({
        name: 'run-skill',
        report: createSkillReport({ skill: 'run-skill' }),
      });

      await runPRWorkflow(
        mockOctokit,
        createDefaultInputs(),
        'pull_request',
        EVENT_PAYLOAD_PATH,
        PARTIAL_MATCH_FIXTURES_DIR
      );

      const createCheck = vi.mocked(mockOctokit.checks.create);
      const updateCheck = vi.mocked(mockOctokit.checks.update);

      expect(mockRunSkillTask).toHaveBeenCalledTimes(1);
      expect(mockRunSkillTask.mock.calls[0]![0].displayName).toBe('run-skill');
      expect(createCheck).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'warden: skipped-skill' })
      );
      expect(createCheck).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'warden: run-skill' })
      );
      expect(updateCheck).toHaveBeenCalledWith(
        expect.objectContaining({
          conclusion: 'neutral',
          output: expect.objectContaining({
            title: 'Skipped',
            summary: expect.stringContaining('Trigger did not run for this event.'),
          }),
        })
      );

      // skipped-skill's paths filter (docs/**) doesn't match this event's
      // changed files — deriveSkippedReason's path_filter fallthrough.
      const [, , , finalOptions] = mockWriteFindingsOutput.mock.calls[0]!;
      expect(finalOptions?.skippedTriggers).toEqual([
        expect.objectContaining({ skillName: 'skipped-skill', reason: 'path_filter' }),
      ]);
    });

    it('creates neutral checks for triggers skipped by pull request action', async () => {
      mockFetchExistingComments.mockResolvedValue([]);

      await runPRWorkflow(
        mockOctokit,
        createDefaultInputs(),
        'pull_request',
        EVENT_PAYLOAD_PATH,
        ACTION_MISMATCH_FIXTURES_DIR
      );

      expect(mockRunSkillTask).not.toHaveBeenCalled();
      expect(mockOctokit.checks.create).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'warden: labeled-skill' })
      );
      expect(mockOctokit.checks.update).toHaveBeenCalledWith(
        expect.objectContaining({
          conclusion: 'neutral',
          output: expect.objectContaining({
            title: 'Skipped',
            summary: expect.stringContaining('Trigger did not run for this event.'),
          }),
        })
      );

      // The trigger only fires on 'labeled'; this fixture replays an 'opened'
      // event — deriveSkippedReason's no_event_match branch.
      const [, , , finalOptions] = mockWriteFindingsOutput.mock.calls[0]!;
      expect(finalOptions?.skippedTriggers).toEqual([
        expect.objectContaining({ skillName: 'labeled-skill', reason: 'no_event_match' }),
      ]);
    });

    it('does not create or update any checks when postChecks is false, but still posts the review', async () => {
      const finding = createFinding();
      const report = createSkillReport({ findings: [finding] });
      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report });

      await runPRWorkflow(
        mockOctokit,
        createDefaultInputs({ postChecks: false }),
        'pull_request',
        EVENT_PAYLOAD_PATH,
        FIXTURES_DIR
      );

      expect(mockOctokit.checks.create).not.toHaveBeenCalled();
      expect(mockOctokit.checks.update).not.toHaveBeenCalled();
      expect(mockOctokit.pulls.createReview).toHaveBeenCalledWith(
        expect.objectContaining({
          owner: 'test-owner',
          repo: 'test-repo',
          pull_number: 123,
          commit_id: PR_HEAD_SHA,
        })
      );
    });

    it('warden.toml defaults.postChecks overrides the post-checks action input', async () => {
      const finding = createFinding();
      const report = createSkillReport({ findings: [finding] });
      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report });

      const tempDir = mkdtempSync(join(tmpdir(), 'warden-post-checks-config-'));
      writeFileSync(
        join(tempDir, 'warden.toml'),
        [
          'version = 1',
          '',
          '[defaults]',
          'postChecks = false',
          '',
          '[[skills]]',
          'name = "test-skill"',
          '',
          '[[skills.triggers]]',
          'type = "pull_request"',
          'actions = ["opened", "synchronize"]',
          '',
        ].join('\n')
      );

      try {
        await runPRWorkflow(
          mockOctokit,
          createDefaultInputs({ postChecks: true }),
          'pull_request',
          EVENT_PAYLOAD_PATH,
          tempDir
        );
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }

      expect(mockOctokit.checks.create).not.toHaveBeenCalled();
      expect(mockOctokit.checks.update).not.toHaveBeenCalled();
      expect(mockOctokit.pulls.createReview).toHaveBeenCalled();
    });

    it('report mode does not create or update any checks when postChecks is false, but still posts the review', async () => {
      const finding = createFinding();
      const report = createSkillReport({ findings: [finding] });
      const findingsFile = writeFindingsArtifact([report], [
        {
          triggerName: 'test-skill',
          skillName: 'test-skill',
          report,
        },
      ]);

      try {
        await runPRWorkflow(
          mockOctokit,
          createDefaultInputs({ mode: 'report', findingsFile, postChecks: false }),
          'pull_request',
          EVENT_PAYLOAD_PATH,
          FIXTURES_DIR
        );
      } finally {
        rmSync(dirname(findingsFile), { recursive: true, force: true });
      }

      expect(mockRunSkillTask).not.toHaveBeenCalled();
      expect(mockOctokit.checks.create).not.toHaveBeenCalled();
      expect(mockOctokit.checks.update).not.toHaveBeenCalled();
      expect(mockOctokit.pulls.createReview).toHaveBeenCalledWith(
        expect.objectContaining({
          owner: 'test-owner',
          repo: 'test-repo',
          pull_number: 123,
          commit_id: PR_HEAD_SHA,
        })
      );
    });

    it('org base config postChecks=false wins over a repo config postChecks=true', async () => {
      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report: createSkillReport() });

      await runPRWorkflow(
        mockOctokit,
        createDefaultInputs({
          baseConfigPath: '.warden-org/warden.toml',
          baseSkillRoot: '.warden-org',
        }),
        'pull_request',
        EVENT_PAYLOAD_PATH,
        LAYERED_AUXILIARY_MODEL_FIXTURES_DIR
      );

      expect(mockOctokit.checks.create).not.toHaveBeenCalled();
      expect(mockOctokit.checks.update).not.toHaveBeenCalled();
    });
  });

  describe('event context building', () => {
    it('passes file changes to skill runner', async () => {
      const customFiles = [
        {
          filename: 'src/custom.ts',
          status: 'added',
          additions: 50,
          deletions: 0,
          patch: '@@ -0,0 +1,50 @@\n+// new file',
        },
      ];

      mockOctokit = createMockOctokit({ prFiles: customFiles });
      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report: createSkillReport() });

      await runPRWorkflow(mockOctokit, createDefaultInputs(), 'pull_request', EVENT_PAYLOAD_PATH, FIXTURES_DIR);

      // runSkillTask receives options with context containing the custom files
      const [taskOptions] = mockRunSkillTask.mock.calls[0]!;
      expect(taskOptions.context.pullRequest?.files).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            filename: 'src/custom.ts',
            status: 'added',
          }),
        ])
      );
    });
  });

  describe('review dismissal', () => {
    it('does not dismiss while a comment on a carried-forward hunk is open', async () => {
      vi.mocked(mockOctokit.pulls.listReviews).mockResolvedValue({
        data: [{ id: 42, state: 'CHANGES_REQUESTED', user: { login: 'warden[bot]' } }],
      } as ListReviewsResponse);
      mockFetchExistingComments.mockResolvedValue([
        createExistingWardenComment({ skills: ['test-skill'], line: 10 }),
      ]);
      const report = createSkillReport({
        findings: [],
        incremental: {
          externalId: 'warden-incremental:v1:abc',
          baselineSha: PREVIOUS_HEAD_SHA,
          carriedRanges: [{ path: 'src/test.ts', startLine: 8, endLine: 12 }],
          complete: true,
        },
      });
      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report });

      await runPRWorkflow(mockOctokit, createDefaultInputs({ failOn: 'high' }), 'pull_request', EVENT_PAYLOAD_PATH, FIXTURES_DIR);

      expect(mockOctokit.pulls.dismissReview).not.toHaveBeenCalled();
    });

    it('records a baseline only after the review with its findings is posted', async () => {
      const report = createSkillReport({
        findings: [createFinding()],
        incremental: { externalId: 'warden-incremental:v1:abc', carriedRanges: [], complete: true },
      });
      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report });

      await runPRWorkflow(mockOctokit, createDefaultInputs(), 'pull_request', EVENT_PAYLOAD_PATH, FIXTURES_DIR);

      expect(mockOctokit.pulls.createReview).toHaveBeenCalled();
      expect(mockOctokit.checks.update).toHaveBeenCalledWith(
        expect.objectContaining({ external_id: 'warden-incremental:v1:abc@base123sha456' })
      );
    });

    it('leaves the files of findings that failed to post out of the baseline', async () => {
      // Regression: one undelivered finding used to drop the baseline for every file.
      const report = createSkillReport({
        findings: [createFinding()],
        incremental: { externalId: 'warden-incremental:v1:abc', carriedRanges: [], complete: true },
      });
      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report });
      vi.mocked(mockOctokit.pulls.createReview).mockRejectedValue(new Error('Bad review credentials'));

      await runPRWorkflow(mockOctokit, createDefaultInputs(), 'pull_request', EVENT_PAYLOAD_PATH, FIXTURES_DIR);

      const marked = vi.mocked(mockOctokit.checks.update).mock.calls
        .map(([args]) => args)
        .find((args) => args?.external_id === 'warden-incremental:v1:abc@base123sha456');
      expect(readUncoveredMarker(marked?.output?.text)).toEqual(new Set(['src/test.ts']));
      expect(marked?.output).toEqual(expect.objectContaining({ title: 'Check title', summary: 'Check summary' }));
    });

    it('records no baseline when a finding with no file fails to post', async () => {
      const report = createSkillReport({
        findings: [createFinding({ location: undefined })],
        incremental: { externalId: 'warden-incremental:v1:abc', carriedRanges: [], complete: true },
      });
      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report });
      vi.mocked(mockOctokit.pulls.createReview).mockRejectedValue(new Error('Bad review credentials'));

      await runPRWorkflow(mockOctokit, createDefaultInputs(), 'pull_request', EVENT_PAYLOAD_PATH, FIXTURES_DIR);

      expect(mockOctokit.checks.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ external_id: expect.anything() })
      );
    });

    it('records no baseline when the run requested changes', async () => {
      const report = createSkillReport({
        findings: [createFinding({ severity: 'high' })],
        incremental: { externalId: 'warden-incremental:v1:abc', carriedRanges: [], complete: true },
      });
      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report });

      await runPRWorkflow(
        mockOctokit,
        createDefaultInputs({ failOn: 'high', requestChanges: true }),
        'pull_request',
        EVENT_PAYLOAD_PATH,
        FIXTURES_DIR
      );

      expect(mockOctokit.pulls.createReview).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'REQUEST_CHANGES' })
      );
      expect(mockOctokit.checks.update).not.toHaveBeenCalledWith(
        expect.objectContaining({ external_id: expect.anything() })
      );
    });

    it('does not dismiss when comments could not be fetched and hunks were carried', async () => {
      vi.mocked(mockOctokit.pulls.listReviews).mockResolvedValue({
        data: [{ id: 42, state: 'CHANGES_REQUESTED', user: { login: 'warden[bot]' } }],
      } as ListReviewsResponse);
      mockFetchExistingComments.mockRejectedValue(new Error('GraphQL unavailable'));
      const report = createSkillReport({
        findings: [],
        incremental: {
          externalId: 'warden-incremental:v1:abc',
          baselineSha: PREVIOUS_HEAD_SHA,
          carriedRanges: [{ path: 'src/test.ts', startLine: 8, endLine: 12 }],
          complete: true,
        },
      });
      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report });

      await runPRWorkflow(mockOctokit, createDefaultInputs({ failOn: 'high' }), 'pull_request', EVENT_PAYLOAD_PATH, FIXTURES_DIR);

      expect(mockOctokit.pulls.dismissReview).not.toHaveBeenCalled();
    });

    it('dismisses previous CHANGES_REQUESTED when all comments resolved', async () => {
      // Previous review was CHANGES_REQUESTED
      vi.mocked(mockOctokit.pulls.listReviews).mockResolvedValue({
        data: [{ id: 42, state: 'CHANGES_REQUESTED', user: { login: 'warden[bot]' } }],
      } as ListReviewsResponse);

      // Current run has no findings
      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report: createSkillReport({ findings: [] }) });

      // failOn must be configured for dismiss to work
      await runPRWorkflow(mockOctokit, createDefaultInputs({ failOn: 'high' }), 'pull_request', EVENT_PAYLOAD_PATH, FIXTURES_DIR);

      const dismissReview = vi.mocked(mockOctokit.pulls.dismissReview);
      expect(dismissReview).toHaveBeenCalledWith(
        expect.objectContaining({
          owner: 'test-owner',
          repo: 'test-repo',
          pull_number: 123,
          review_id: 42,
          message: expect.stringContaining('resolved'),
        })
      );
    });

    it('does not dismiss when unresolved blocking findings remain', async () => {
      // Previous review was CHANGES_REQUESTED
      vi.mocked(mockOctokit.pulls.listReviews).mockResolvedValue({
        data: [{ id: 42, state: 'CHANGES_REQUESTED', user: { login: 'warden[bot]' } }],
      } as ListReviewsResponse);

      // Current run still has blocking findings
      const finding = createFinding({ severity: 'high' });
      mockRunSkillTask.mockResolvedValue({
        name: 'test-trigger',
        report: createSkillReport({ findings: [finding] }),
      });

      await runPRWorkflow(
        mockOctokit,
        createDefaultInputs({ failOn: 'high', requestChanges: true }),
        'pull_request',
        EVENT_PAYLOAD_PATH,
        FIXTURES_DIR
      );

      const dismissReview = vi.mocked(mockOctokit.pulls.dismissReview);
      expect(dismissReview).not.toHaveBeenCalled();
    });

    it('does not dismiss when no previous CHANGES_REQUESTED review', async () => {
      // Previous review was just a COMMENT (not CHANGES_REQUESTED)
      vi.mocked(mockOctokit.pulls.listReviews).mockResolvedValue({
        data: [{ id: 42, state: 'COMMENTED', user: { login: 'warden[bot]' } }],
      } as ListReviewsResponse);

      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report: createSkillReport({ findings: [] }) });

      await runPRWorkflow(mockOctokit, createDefaultInputs(), 'pull_request', EVENT_PAYLOAD_PATH, FIXTURES_DIR);

      const dismissReview = vi.mocked(mockOctokit.pulls.dismissReview);
      expect(dismissReview).not.toHaveBeenCalled();
    });

    it('does not dismiss when failOn is removed from config', async () => {
      // Previous review was CHANGES_REQUESTED (from when failOn was configured)
      vi.mocked(mockOctokit.pulls.listReviews).mockResolvedValue({
        data: [{ id: 42, state: 'CHANGES_REQUESTED', user: { login: 'warden[bot]' } }],
      } as ListReviewsResponse);

      // Current run has no findings and no failOn — config was changed between runs
      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report: createSkillReport({ findings: [] }) });

      await runPRWorkflow(
        mockOctokit,
        createDefaultInputs({ failOn: undefined }),
        'pull_request',
        EVENT_PAYLOAD_PATH,
        FIXTURES_DIR
      );

      // Should NOT dismiss — without failOn we can't verify the threshold is still met
      const dismissReview = vi.mocked(mockOctokit.pulls.dismissReview);
      expect(dismissReview).not.toHaveBeenCalled();
    });
  });

  describe('fix evaluation integration', () => {
    it('calls evaluateFixAttempts when unresolved Warden comments exist', async () => {
      // Existing unresolved Warden comments
      mockFetchExistingComments.mockResolvedValue([createExistingWardenComment()]);

      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report: createSkillReport() });

      await runPRWorkflow(mockOctokit, createDefaultInputs(), 'pull_request', EVENT_PAYLOAD_PATH, FIXTURES_DIR);

      expect(mockEvaluateFixAttempts).toHaveBeenCalledWith(
        mockOctokit,
        expect.arrayContaining([expect.objectContaining({ isWarden: true })]),
        expect.objectContaining({
          owner: 'test-owner',
          repo: 'test-repo',
          baseSha: PREVIOUS_HEAD_SHA,
          headSha: PR_HEAD_SHA,
        }),
        expect.any(Array),
        'test-api-key',
        expect.objectContaining({ runtime: 'pi' })
      );
    });

    it('runs Pi fix evaluation without a legacy Anthropic API key', async () => {
      mockFetchExistingComments.mockResolvedValue([createExistingWardenComment()]);

      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report: createSkillReport() });

      await runPRWorkflow(
        mockOctokit,
        createDefaultInputs({ anthropicApiKey: '', oauthToken: '' }),
        'pull_request',
        EVENT_PAYLOAD_PATH,
        FIXTURES_DIR
      );

      expect(mockEvaluateFixAttempts).toHaveBeenCalledWith(
        mockOctokit,
        expect.arrayContaining([expect.objectContaining({ isWarden: true })]),
        expect.any(Object),
        expect.any(Array),
        '',
        expect.objectContaining({ runtime: 'pi' })
      );
    });

    it('keeps base auxiliary defaults for workflow-level fix evaluation', async () => {
      mockFetchExistingComments.mockResolvedValue([createExistingWardenComment()]);

      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report: createSkillReport() });

      await runPRWorkflow(
        mockOctokit,
        createDefaultInputs({
          baseConfigPath: '.warden-org/warden.toml',
          baseSkillRoot: '.warden-org',
        }),
        'pull_request',
        EVENT_PAYLOAD_PATH,
        LAYERED_AUXILIARY_MODEL_FIXTURES_DIR
      );

      expect(mockEvaluateFixAttempts).toHaveBeenCalledWith(
        mockOctokit,
        expect.arrayContaining([expect.objectContaining({ isWarden: true })]),
        expect.objectContaining({
          owner: 'test-owner',
          repo: 'test-repo',
          baseSha: PREVIOUS_HEAD_SHA,
          headSha: PR_HEAD_SHA,
        }),
        expect.any(Array),
        'test-api-key',
        expect.objectContaining({
          runtime: 'pi',
          model: 'anthropic/org-aux-model',
          effort: 'high',
          maxRetries: 7,
        })
      );
    });

    it('does not call evaluateFixAttempts when no existing comments', async () => {
      mockFetchExistingComments.mockResolvedValue([]);
      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report: createSkillReport() });

      await runPRWorkflow(mockOctokit, createDefaultInputs(), 'pull_request', EVENT_PAYLOAD_PATH, FIXTURES_DIR);

      expect(mockEvaluateFixAttempts).not.toHaveBeenCalled();
    });

    it('skips fix evaluation for comments posted on the current head commit', async () => {
      mockFetchExistingComments.mockResolvedValue([
        createExistingWardenComment({ originalCommitSha: PR_HEAD_SHA }),
      ]);

      mockRunSkillTask.mockResolvedValue({ name: 'test-trigger', report: createSkillReport() });

      await runPRWorkflow(mockOctokit, createDefaultInputs(), 'pull_request', EVENT_PAYLOAD_PATH, FIXTURES_DIR);

      expect(mockEvaluateFixAttempts).not.toHaveBeenCalled();
    });

    it('does not auto-resolve comments matched by current-run deduplication', async () => {
      const existingComment = createExistingWardenComment({
        title: 'Old warning wording',
        description: 'Old description',
        contentHash: 'oldhash',
      });
      const finding = createFinding({
        severity: 'high',
        title: 'Current warning wording',
        description: 'Current description',
        location: { path: 'src/test.ts', startLine: 10 },
      });

      mockFetchExistingComments.mockResolvedValue([existingComment]);
      mockRunSkillTask.mockResolvedValue({
        name: 'test-trigger',
        report: createSkillReport({ findings: [finding] }),
      });
      mockDeduplicateFindings.mockResolvedValue({
        newFindings: [],
        duplicateActions: [
          {
            type: 'update_warden',
            originalFindingId: finding.id,
            finding,
            existingComment,
            matchType: 'semantic',
          },
        ],
      });

      await runPRWorkflow(
        mockOctokit,
        createDefaultInputs({ failOn: 'high', requestChanges: true }),
        'pull_request',
        EVENT_PAYLOAD_PATH,
        FIXTURES_DIR
      );

      expect(mockEvaluateFixAttempts).not.toHaveBeenCalled();
      expect(mockOctokit.graphql).not.toHaveBeenCalled();
    });
  });

  describe('no triggers matched cleanup', () => {
    it('requires Claude auth before cleanup fix evaluation', async () => {
      mockFetchExistingComments.mockResolvedValue([
        createExistingWardenComment({
          path: 'src/old-file.ts',
          line: 5,
          title: 'Unused import',
          description: 'Remove unused import',
          contentHash: 'hash1',
        }),
      ]);

      await expect(
        runPRWorkflow(
          mockOctokit,
          createDefaultInputs({ anthropicApiKey: '', oauthToken: '' }),
          'pull_request',
          EVENT_PAYLOAD_PATH,
          NO_MATCH_RUNTIME_CLAUDE_FIXTURES_DIR
        )
      ).rejects.toThrow('setFailed');

      expect(mockSetFailed).toHaveBeenCalledWith(
        expect.stringContaining('Authentication not found')
      );
      expect(mockOctokit.checks.update).toHaveBeenCalledWith(
        expect.objectContaining({
          check_run_id: 1,
          conclusion: 'failure',
          output: expect.objectContaining({
            title: 'Warden failed',
            summary: expect.stringContaining('Authentication not found'),
          }),
        })
      );
      expect(mockEvaluateFixAttempts).not.toHaveBeenCalled();
      expect(mockRunSkillTask).not.toHaveBeenCalled();
    });

    it('resolves stale comments when no triggers match but Warden comments exist', async () => {
      // PR files are src/test.ts, but no-match fixture has paths: ["docs/**"]
      // so no triggers will match
      mockFetchExistingComments.mockResolvedValue([
        createExistingWardenComment({
          path: 'src/old-file.ts',
          line: 5,
          title: 'Unused import',
          description: 'Remove unused import',
          contentHash: 'hash1',
        }),
      ]);

      await runPRWorkflow(
        mockOctokit, createDefaultInputs(), 'pull_request',
        EVENT_PAYLOAD_PATH, NO_MATCH_FIXTURES_DIR
      );

      // Should fetch existing comments for cleanup
      expect(mockFetchExistingComments).toHaveBeenCalledWith(
        mockOctokit, 'test-owner', 'test-repo', 123
      );

      // Should run fix evaluation with empty findings
      expect(mockEvaluateFixAttempts).toHaveBeenCalledWith(
        mockOctokit,
        expect.arrayContaining([expect.objectContaining({ isWarden: true })]),
        expect.objectContaining({
          owner: 'test-owner',
          repo: 'test-repo',
        }),
        [],
        'test-api-key',
        expect.objectContaining({ runtime: 'pi' })
      );

      // Should NOT run skill tasks (no triggers matched)
      expect(mockRunSkillTask).not.toHaveBeenCalled();
    });

    it('skips cleanup when no triggers match and the PR head has advanced', async () => {
      vi.mocked(mockOctokit.pulls.get).mockResolvedValueOnce(createGetPullResponse('new-head-sha'));
      vi.mocked(mockOctokit.pulls.listReviews).mockResolvedValue({
        data: [{ id: 42, state: 'CHANGES_REQUESTED', user: { login: 'warden[bot]' } }],
      } as ListReviewsResponse);
      mockFetchExistingComments.mockResolvedValue([createExistingWardenComment()]);

      await runPRWorkflow(
        mockOctokit, createDefaultInputs(), 'pull_request',
        EVENT_PAYLOAD_PATH, NO_MATCH_FIXTURES_DIR
      );

      expect(mockFetchExistingComments).not.toHaveBeenCalled();
      expect(mockEvaluateFixAttempts).not.toHaveBeenCalled();
      expect(mockOctokit.pulls.dismissReview).not.toHaveBeenCalled();
      expect(mockRunSkillTask).not.toHaveBeenCalled();
    });

    it('stops cleanup writes when the PR head advances after cleanup starts', async () => {
      // Advance the clock past the gate TTL inside fix evaluation so the
      // pre-write check re-verifies the head and sees it advanced.
      let now = 1_750_000_000_000;
      const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        vi.mocked(mockOctokit.pulls.get)
          .mockResolvedValueOnce(createGetPullResponse(PR_HEAD_SHA))
          .mockResolvedValueOnce(createGetPullResponse('new-head-sha'));
        vi.mocked(mockOctokit.pulls.listReviews).mockResolvedValue({
          data: [{ id: 42, state: 'CHANGES_REQUESTED', user: { login: 'warden[bot]' } }],
        } as ListReviewsResponse);
        mockFetchExistingComments.mockResolvedValue([
          createExistingWardenComment({
            path: 'src/old-file.ts',
            line: 5,
            title: 'Bug',
            description: 'Fix this',
            contentHash: 'hash1',
          }),
        ]);
        mockEvaluateFixAttempts.mockImplementation(async () => {
          now += 60_000;
          return {
            toResolve: [{
              id: 1,
              path: 'src/old-file.ts',
              line: 5,
              title: 'Bug',
              description: 'Fix this',
              contentHash: 'hash1',
              isWarden: true,
              isResolved: false,
              threadId: 'thread-1',
            }],
            toReply: [],
            evaluations: [],
            skipped: 0,
            evaluated: 1,
            failedEvaluations: 0,
            uniqueFindingsEvaluated: 1,
            uniqueFindingsCodeChanged: 1,
            uniqueFindingsResolved: 1,
            usage: { inputTokens: 0, outputTokens: 0, costUSD: 0 },
          };
        });

        await runPRWorkflow(
          mockOctokit, createDefaultInputs(), 'pull_request',
          EVENT_PAYLOAD_PATH, NO_MATCH_FIXTURES_DIR
        );

        expect(mockEvaluateFixAttempts).toHaveBeenCalled();
        expect(mockOctokit.graphql).not.toHaveBeenCalled();
        expect(mockOctokit.pulls.dismissReview).not.toHaveBeenCalled();
        expect(mockRunSkillTask).not.toHaveBeenCalled();
      } finally {
        dateNowSpy.mockRestore();
      }
    });

    it('normalizes empty auxiliary default before cleanup fix evaluation', async () => {
      mockFetchExistingComments.mockResolvedValue([
        createExistingWardenComment({
          path: 'src/old-file.ts',
          line: 5,
          title: 'Unused import',
          description: 'Remove unused import',
          contentHash: 'hash1',
        }),
      ]);

      await runPRWorkflow(
        mockOctokit,
        createDefaultInputs(),
        'pull_request',
        EVENT_PAYLOAD_PATH,
        NO_MATCH_EMPTY_AUXILIARY_MODEL_FIXTURES_DIR
      );

      expect(mockEvaluateFixAttempts).toHaveBeenCalledWith(
        mockOctokit,
        expect.any(Array),
        expect.any(Object),
        [],
        'test-api-key',
        expect.objectContaining({
          model: undefined,
        })
      );
      expect(mockRunSkillTask).not.toHaveBeenCalled();
    });

    it('dismisses CHANGES_REQUESTED when all comments resolved during cleanup', async () => {
      // Previous review was CHANGES_REQUESTED
      vi.mocked(mockOctokit.pulls.listReviews).mockResolvedValue({
        data: [{ id: 42, state: 'CHANGES_REQUESTED', user: { login: 'warden[bot]' } }],
      } as ListReviewsResponse);

      // One unresolved Warden comment
      mockFetchExistingComments.mockResolvedValue([
        createExistingWardenComment({
          path: 'src/old-file.ts',
          line: 5,
          title: 'Bug',
          description: 'Fix this',
          contentHash: 'hash1',
        }),
      ]);

      // Fix evaluation resolves the comment
      mockEvaluateFixAttempts.mockResolvedValue({
        toResolve: [{
          id: 1,
          path: 'src/old-file.ts',
          line: 5,
          title: 'Bug',
          description: 'Fix this',
          contentHash: 'hash1',
          isWarden: true,
          isResolved: false,
          threadId: 'thread-1',
        }],
        toReply: [],
        evaluations: [],
        skipped: 0,
        evaluated: 1,
        failedEvaluations: 0,
        uniqueFindingsEvaluated: 1,
        uniqueFindingsCodeChanged: 1,
        uniqueFindingsResolved: 1,
        usage: { inputTokens: 0, outputTokens: 0, costUSD: 0 },
      });

      await runPRWorkflow(
        mockOctokit, createDefaultInputs(), 'pull_request',
        EVENT_PAYLOAD_PATH, NO_MATCH_FIXTURES_DIR
      );

      const dismissReview = vi.mocked(mockOctokit.pulls.dismissReview);
      expect(dismissReview).toHaveBeenCalledWith(
        expect.objectContaining({
          owner: 'test-owner',
          repo: 'test-repo',
          pull_number: 123,
          review_id: 42,
          message: expect.stringContaining('resolved'),
        })
      );
      expect(mockWriteFindingsOutput).toHaveBeenLastCalledWith(
        [],
        expect.any(Object),
        [
          expect.objectContaining({
            outcome: 'resolved',
            skill: undefined,
            resolvedReason: 'fix_evaluation',
          }),
        ],
        expect.objectContaining({
          configuredSkills: [{ name: 'test-skill', triggered: false }],
        })
      );
    });

    it('does NOT dismiss when unresolved comments remain after cleanup', async () => {
      // Previous review was CHANGES_REQUESTED
      vi.mocked(mockOctokit.pulls.listReviews).mockResolvedValue({
        data: [{ id: 42, state: 'CHANGES_REQUESTED', user: { login: 'warden[bot]' } }],
      } as ListReviewsResponse);

      // One unresolved Warden comment
      mockFetchExistingComments.mockResolvedValue([
        createExistingWardenComment({
          path: 'src/old-file.ts',
          line: 5,
          title: 'Bug',
          description: 'Fix this',
          contentHash: 'hash1',
        }),
      ]);

      // Fix evaluation says comment is NOT fixed (toReply has it)
      mockEvaluateFixAttempts.mockResolvedValue({
        toResolve: [],
        toReply: [{
          comment: {
            id: 1,
            path: 'src/old-file.ts',
            line: 5,
            title: 'Bug',
            description: 'Fix this',
            contentHash: 'hash1',
            isWarden: true,
            isResolved: false,
            threadId: 'thread-1',
          },
          replyBody: 'Still not fixed',
          commitSha: 'abc123def456',
        }],
        evaluations: [],
        skipped: 0,
        evaluated: 1,
        failedEvaluations: 0,
        uniqueFindingsEvaluated: 1,
        uniqueFindingsCodeChanged: 0,
        uniqueFindingsResolved: 0,
        usage: { inputTokens: 0, outputTokens: 0, costUSD: 0 },
      });

      await runPRWorkflow(
        mockOctokit, createDefaultInputs(), 'pull_request',
        EVENT_PAYLOAD_PATH, NO_MATCH_FIXTURES_DIR
      );

      const dismissReview = vi.mocked(mockOctokit.pulls.dismissReview);
      expect(dismissReview).not.toHaveBeenCalled();
    });

    it('keeps open comments when the event action matches no trigger', async () => {
      // The trigger only fires on 'labeled'; this 'opened' event never reviewed
      // src/test.ts, so the comment on it is not stale.
      vi.mocked(mockOctokit.pulls.listReviews).mockResolvedValue({
        data: [{ id: 42, state: 'CHANGES_REQUESTED', user: { login: 'warden[bot]' } }],
      } as ListReviewsResponse);
      mockFetchExistingComments.mockResolvedValue([createExistingWardenComment()]);

      await runPRWorkflow(
        mockOctokit, createDefaultInputs(), 'pull_request',
        EVENT_PAYLOAD_PATH, ACTION_MISMATCH_FIXTURES_DIR
      );

      expect(mockRunSkillTask).not.toHaveBeenCalled();
      expect(mockEvaluateFixAttempts).not.toHaveBeenCalled();
      expect(mockOctokit.graphql).not.toHaveBeenCalledWith(
        expect.stringContaining('resolveReviewThread'),
        expect.anything()
      );
      expect(mockOctokit.pulls.dismissReview).not.toHaveBeenCalled();
    });

    it('report mode keeps open comments when the event action matches no trigger', async () => {
      const findingsFile = writeFindingsArtifact([], []);
      mockFetchExistingComments.mockResolvedValue([createExistingWardenComment()]);

      try {
        await runPRWorkflow(
          mockOctokit,
          createDefaultInputs({ mode: 'report', findingsFile }),
          'pull_request',
          EVENT_PAYLOAD_PATH,
          ACTION_MISMATCH_FIXTURES_DIR
        );
      } finally {
        rmSync(dirname(findingsFile), { recursive: true, force: true });
      }

      expect(mockEvaluateFixAttempts).not.toHaveBeenCalled();
      expect(mockOctokit.graphql).not.toHaveBeenCalledWith(
        expect.stringContaining('resolveReviewThread'),
        expect.anything()
      );
    });

    it('skips cleanup when no existing Warden comments', async () => {
      mockFetchExistingComments.mockResolvedValue([]);

      await runPRWorkflow(
        mockOctokit, createDefaultInputs(), 'pull_request',
        EVENT_PAYLOAD_PATH, NO_MATCH_FIXTURES_DIR
      );

      // fetchExistingComments called, but evaluateFixAttempts should NOT be called
      expect(mockFetchExistingComments).toHaveBeenCalled();
      expect(mockEvaluateFixAttempts).not.toHaveBeenCalled();
    });

    it('skips cleanup when only non-Warden comments exist', async () => {
      // External comments should not trigger cleanup
      mockFetchExistingComments.mockResolvedValue([
        {
          id: 1,
          path: 'src/test.ts',
          line: 10,
          title: 'Human review',
          description: 'Please fix this',
          contentHash: 'hash1',
          isWarden: false,
          isResolved: false,
        },
      ]);

      await runPRWorkflow(
        mockOctokit, createDefaultInputs(), 'pull_request',
        EVENT_PAYLOAD_PATH, NO_MATCH_FIXTURES_DIR
      );

      // Comments fetched, but no fix evaluation since no Warden comments
      expect(mockFetchExistingComments).toHaveBeenCalled();
      expect(mockEvaluateFixAttempts).not.toHaveBeenCalled();
    });
  });
});
