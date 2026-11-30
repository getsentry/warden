import { describe, it, expect, vi, afterEach, beforeAll, afterAll } from 'vitest';
import { APIError } from '@anthropic-ai/sdk';
import type { SkillDefinition } from '../config/schema.js';
import type { HunkWithContext } from '../diff/index.js';
import type { EventContext, Finding, UsageStats } from '../types/index.js';
import { analyzeFile, buildSourceSnippet, filterOutOfRangeFindings, runSkill } from './analyze.js';
import type { PreparedFile } from './types.js';
import { getRuntime, type Runtime, type SkillRunRequest } from './runtimes/index.js';
import { ProviderFailureCircuitBreaker } from './circuit-breaker.js';
import { SkillRunnerError, WardenAuthenticationError } from './errors.js';
import { Sentry } from '../sentry.js';
import { startTracedSpan } from '../sentry-trace.js';
import { AsyncWorkQueue } from '../utils/index.js';
import { resolveSkillAsync } from '../skills/loader.js';

vi.mock('./runtimes/index.js', () => ({
  getRuntime: vi.fn(),
  getRuntimeProviderOptions: vi.fn(() => undefined),
}));

beforeAll(() => {
  Sentry.init({
    dsn: 'https://public@example.com/1',
    tracesSampleRate: 1,
    transport: () => ({
      send: vi.fn(async () => ({})),
      flush: vi.fn(async () => true),
    }),
  });
});

afterAll(async () => {
  await Sentry.close(0);
});

function makeFinding(startLine: number, id = `f-${startLine}`): Finding {
  return {
    id,
    severity: 'medium',
    confidence: 'high',
    title: `Finding at line ${startLine}`,
    description: 'test',
    location: { path: 'file.ts', startLine },
  };
}

function makeGeneralFinding(id = 'general'): Finding {
  return {
    id,
    severity: 'low',
    title: 'General finding',
    description: 'no location',
  };
}

function makeUsage(): UsageStats {
  return { inputTokens: 10, outputTokens: 5, costUSD: 0.001 };
}

function makeAbortError(): Error {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function makePreparedFile(hunkCount = 1): PreparedFile {
  const hunks: HunkWithContext[] = Array.from({ length: hunkCount }, (_, index) => {
    const line = index + 1;
    return {
      filename: 'src/example.ts',
      hunk: {
        oldStart: line,
        oldCount: 1,
        newStart: line,
        newCount: 1,
        content: `@@ -${line},1 +${line},1 @@\n-old\n+new`,
        lines: ['-old', '+new'],
      },
      contextBefore: [],
      contextAfter: [],
      contextStartLine: line,
      language: 'typescript',
    };
  });
  return {
    filename: 'src/example.ts',
    hunks,
  };
}

function makeContextWithThreeHunks(): EventContext {
  return {
    eventType: 'pull_request',
    action: 'opened',
    repository: { owner: 'o', name: 'r', fullName: 'o/r', defaultBranch: 'main' },
    repoPath: '/tmp/repo',
    pullRequest: {
      number: 1,
      title: 'Test PR',
      body: '',
      author: 'test',
      baseBranch: 'main',
      headBranch: 'feature',
      headSha: 'head',
      baseSha: 'base',
      files: [{
        filename: 'src/example.ts',
        status: 'modified',
        additions: 3,
        deletions: 3,
        patch: [
          '@@ -10,1 +10,1 @@',
          '-old10',
          '+new10',
          '@@ -100,1 +100,1 @@',
          '-old100',
          '+new100',
          '@@ -200,1 +200,1 @@',
          '-old200',
          '+new200',
        ].join('\n'),
        chunks: 3,
      }],
    },
  };
}

function makeContextWithTwoHunks(): EventContext {
  return {
    eventType: 'pull_request',
    action: 'opened',
    repository: { owner: 'o', name: 'r', fullName: 'o/r', defaultBranch: 'main' },
    repoPath: '/tmp/repo',
    pullRequest: {
      number: 1,
      title: 'Test PR',
      body: '',
      author: 'test',
      baseBranch: 'main',
      headBranch: 'feature',
      headSha: 'head',
      baseSha: 'base',
      files: [{
        filename: 'src/example.ts',
        status: 'modified',
        additions: 2,
        deletions: 2,
        patch: [
          '@@ -10,1 +10,1 @@',
          '-old10',
          '+new10',
          '@@ -100,1 +100,1 @@',
          '-old100',
          '+new100',
        ].join('\n'),
        chunks: 2,
      }],
    },
  };
}

function makeContextWithOneHunk(): EventContext {
  return {
    eventType: 'pull_request',
    action: 'opened',
    repository: { owner: 'o', name: 'r', fullName: 'o/r', defaultBranch: 'main' },
    repoPath: '/tmp/repo',
    pullRequest: {
      number: 1,
      title: 'Test PR',
      body: '',
      author: 'test',
      baseBranch: 'main',
      headBranch: 'feature',
      headSha: 'head',
      baseSha: 'base',
      files: [{
        filename: 'src/example.ts',
        status: 'modified',
        additions: 1,
        deletions: 1,
        patch: [
          '@@ -10,1 +10,1 @@',
          '-old10',
          '+new10',
        ].join('\n'),
        chunks: 1,
      }],
    },
  };
}

describe('filterOutOfRangeFindings', () => {
  const hunkRange = { start: 10, end: 20 };

  it('preserves finding within hunk range', () => {
    const findings = [makeFinding(15)];
    const { filtered, dropped } = filterOutOfRangeFindings(findings, hunkRange);
    expect(filtered).toEqual(findings);
    expect(dropped).toEqual([]);
  });

  it('preserves findings at range boundaries', () => {
    const findings = [makeFinding(10, 'at-start'), makeFinding(20, 'at-end')];
    const { filtered, dropped } = filterOutOfRangeFindings(findings, hunkRange);
    expect(filtered).toHaveLength(2);
    expect(dropped).toEqual([]);
  });

  it('drops finding below hunk start', () => {
    const findings = [makeFinding(5)];
    const { filtered, dropped } = filterOutOfRangeFindings(findings, hunkRange);
    expect(filtered).toEqual([]);
    expect(dropped).toEqual(findings);
  });

  it('drops finding above hunk end', () => {
    const findings = [makeFinding(25)];
    const { filtered, dropped } = filterOutOfRangeFindings(findings, hunkRange);
    expect(filtered).toEqual([]);
    expect(dropped).toEqual(findings);
  });

  it('preserves finding with no location', () => {
    const findings = [makeGeneralFinding()];
    const { filtered, dropped } = filterOutOfRangeFindings(findings, hunkRange);
    expect(filtered).toEqual(findings);
    expect(dropped).toEqual([]);
  });

  it('filters mixed set correctly', () => {
    const inRange = makeFinding(15, 'in-range');
    const belowRange = makeFinding(3, 'below');
    const aboveRange = makeFinding(50, 'above');
    const general = makeGeneralFinding('general');
    const findings = [inRange, belowRange, aboveRange, general];

    const { filtered, dropped } = filterOutOfRangeFindings(findings, hunkRange);
    expect(filtered).toEqual([inRange, general]);
    expect(dropped).toEqual([belowRange, aboveRange]);
  });

  it('returns empty arrays for empty input', () => {
    const { filtered, dropped } = filterOutOfRangeFindings([], hunkRange);
    expect(filtered).toEqual([]);
    expect(dropped).toEqual([]);
  });
});

describe('buildSourceSnippet', () => {
  it('captures the target line and surrounding reviewed context', () => {
    const hunk: HunkWithContext = {
      filename: 'src/example.ts',
      hunk: {
        oldStart: 10,
        oldCount: 3,
        newStart: 10,
        newCount: 4,
        content: '@@ -10,3 +10,4 @@\n const before = true;\n-oldCall();\n+newCall(userInput);\n+audit();\n const after = true;',
        lines: [
          ' const before = true;',
          '-oldCall();',
          '+newCall(userInput);',
          '+audit();',
          ' const after = true;',
        ],
      },
      contextBefore: ['function release() {', '  const userInput = title;'],
      contextAfter: ['  return true;', '}'],
      contextStartLine: 8,
      language: 'typescript',
    };

    const snippet = buildSourceSnippet(makeFinding(11), hunk, 2);

    expect(snippet).toEqual({
      path: 'file.ts',
      language: 'typescript',
      startLine: 9,
      endLine: 13,
      targetStartLine: 11,
      targetEndLine: 11,
      lines: [
        { line: 9, content: '  const userInput = title;', highlighted: false },
        { line: 10, content: 'const before = true;', highlighted: false },
        { line: 11, content: 'newCall(userInput);', highlighted: true },
        { line: 12, content: 'audit();', highlighted: false },
        { line: 13, content: 'const after = true;', highlighted: false },
      ],
    });
  });

  it('ignores trailing empty diff parser lines when numbering source snippets', () => {
    const hunk: HunkWithContext = {
      filename: 'src/example.ts',
      hunk: {
        oldStart: 10,
        oldCount: 1,
        newStart: 10,
        newCount: 1,
        content: '@@ -10,1 +10,1 @@\n+newCall();\n',
        lines: ['+newCall();', ''],
      },
      contextBefore: [],
      contextAfter: ['after();'],
      contextStartLine: 10,
      language: 'typescript',
    };

    const snippet = buildSourceSnippet(makeFinding(10), hunk, 1);

    expect(snippet?.lines).toEqual([
      { line: 10, content: 'newCall();', highlighted: true },
      { line: 11, content: 'after();', highlighted: false },
    ]);
  });
});

describe('analyzeFile', () => {
  it('passes the advertised built-in skill root to the analysis runtime', async () => {
    const skill = await resolveSkillAsync('security-review', '/tmp/repo');
    const run = vi.fn().mockResolvedValue({ result: {
      status: 'success', text: '{"findings":[]}', errors: [], usage: makeUsage(),
    } });
    vi.mocked(getRuntime).mockReturnValue({ name: 'pi', runSkill: run } as unknown as Runtime);

    await analyzeFile(skill, makePreparedFile(), '/tmp/repo', { runtime: 'pi' });

    expect(run).toHaveBeenCalledWith(expect.objectContaining({
      repoPath: '/tmp/repo',
      skillRoot: skill.rootDir,
      systemPrompt: expect.stringContaining(`This skill is located at: ${skill.rootDir}`),
    }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('queues hunks across files while preserving per-file result order', async () => {
    const releases: (() => void)[] = [];
    const gates = Array.from({ length: 4 }, () => new Promise<void>((resolve) => {
      releases.push(resolve);
    }));
    let nextHunk = 0;
    let active = 0;
    let maxActive = 0;
    const runSkill = vi.fn(async () => {
      const hunkIndex = nextHunk++;
      active++;
      maxActive = Math.max(maxActive, active);
      await gates[hunkIndex];
      active--;
      const findings = hunkIndex < 3 ? [makeFinding(hunkIndex + 1)] : [];
      return {
        result: {
          status: 'success' as const,
          text: JSON.stringify({ findings }),
          errors: [],
          usage: makeUsage(),
        },
      };
    });
    vi.mocked(getRuntime).mockReturnValue({
      name: 'pi',
      runSkill,
      runAuxiliary: vi.fn(),
      runSynthesis: vi.fn(),
    } as unknown as Runtime);
    const completionOrder: number[] = [];
    const queue = new AsyncWorkQueue(2);
    const skill = {
      name: 'security-review',
      description: 'Security review.',
      prompt: 'Return findings as JSON.',
    };

    const firstFile = analyzeFile(
      skill,
      makePreparedFile(3),
      '/tmp/repo',
      { runtime: 'pi' },
      { onHunkComplete: (hunkNum) => completionOrder.push(hunkNum) },
      undefined,
      queue,
    );
    const secondFile = analyzeFile(
      skill,
      makePreparedFile(),
      '/tmp/repo',
      { runtime: 'pi' },
      undefined,
      undefined,
      queue,
    );

    await vi.waitFor(() => expect(runSkill).toHaveBeenCalledTimes(2));
    releases[1]!();
    await vi.waitFor(() => expect(runSkill).toHaveBeenCalledTimes(3));
    releases[2]!();
    await vi.waitFor(() => expect(runSkill).toHaveBeenCalledTimes(4));
    releases[0]!();
    releases[3]!();

    const [result] = await Promise.all([firstFile, secondFile]);
    expect(completionOrder).toEqual([2, 3, 1]);
    expect(result.findings.map((finding) => finding.location?.startLine)).toEqual([1, 2, 3]);
    expect(maxActive).toBe(2);
  });

  it('retries extraction once after a transient auxiliary failure', async () => {
    const runAuxiliary = vi.fn()
      .mockResolvedValueOnce({ success: false, error: 'malformed tool call' })
      .mockResolvedValueOnce({ success: true, data: { findings: [] } });
    vi.mocked(getRuntime).mockReturnValue({
      name: 'pi',
      runSkill: vi.fn().mockResolvedValue({
        result: {
          status: 'success',
          text: 'No security issues found.',
          errors: [],
          usage: makeUsage(),
        },
      }),
      runAuxiliary,
      runSynthesis: vi.fn(),
    } as unknown as Runtime);

    const result = await analyzeFile(
      { name: 'security-review', description: 'Security review.', prompt: 'Return findings as JSON.' },
      makePreparedFile(),
      '/tmp/repo',
      { runtime: 'pi' },
    );

    expect(runAuxiliary).toHaveBeenCalledTimes(2);
    expect(result.failedExtractions).toBe(0);
    expect(result.hunkFailures).toEqual([]);
  });

  it('treats runtime aborts as interruption instead of retry failures', async () => {
    const controller = new AbortController();
    const runSkill = vi.fn(async () => {
      controller.abort();
      throw makeAbortError();
    });
    vi.mocked(getRuntime).mockReturnValue({
      name: 'claude',
      runSkill,
      runAuxiliary: vi.fn(),
      runSynthesis: vi.fn(),
    } as unknown as Runtime);
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const onRetry = vi.fn();
    const onHunkFailed = vi.fn();
    const onChunkComplete = vi.fn();
    const skill: SkillDefinition = {
      name: 'security-review',
      description: 'Security review.',
      prompt: 'Return findings as JSON.',
    };

    const result = await analyzeFile(
      skill,
      makePreparedFile(),
      '/tmp/repo',
      {
        abortController: controller,
        retry: {
          maxRetries: 3,
          initialDelayMs: 1,
          backoffMultiplier: 1,
          maxDelayMs: 1,
        },
      },
      {
        onRetry,
        onHunkFailed,
        onChunkComplete,
      },
    );

    expect(runSkill).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
    expect(onHunkFailed).toHaveBeenCalledWith('1', 'Analysis aborted');
    expect(onChunkComplete).toHaveBeenCalledWith(expect.objectContaining({
      failed: false,
      failureCode: 'aborted',
      failureMessage: 'Analysis aborted',
    }));
    expect(result.failedHunks).toBe(0);
    expect(result.hunkFailures).toEqual([]);
    expect(consoleSpy).not.toHaveBeenCalledWith(expect.stringContaining('All retry attempts failed'));
    consoleSpy.mockRestore();
  });

  it('preserves the response model when the circuit opens on an SDK-reported provider error', async () => {
    const controller = new AbortController();
    const circuitBreaker = new ProviderFailureCircuitBreaker({
      maxConsecutiveProviderFailures: 1,
      abortController: controller,
    });
    const runSkillMock = vi.fn().mockResolvedValue({
      result: {
        status: 'provider_error',
        text: '',
        errors: ['upstream provider error'],
        usage: makeUsage(),
        responseModel: 'claude-sonnet-4-5-20260929',
      },
    });
    vi.mocked(getRuntime).mockReturnValue({
      name: 'claude',
      runSkill: runSkillMock,
      runAuxiliary: vi.fn(),
      runSynthesis: vi.fn(),
    } as unknown as Runtime);

    const result = await analyzeFile(
      {
        name: 'security-review',
        description: 'Security review.',
        prompt: 'Return findings as JSON.',
      },
      makePreparedFile(1),
      '/tmp/repo',
      {
        abortController: controller,
        circuitBreaker,
        concurrency: 1,
        retry: {
          maxRetries: 0,
          initialDelayMs: 1,
          backoffMultiplier: 1,
          maxDelayMs: 1,
        },
      },
    );

    expect(circuitBreaker.reason?.code).toBe('provider_unavailable');
    expect(result.failedHunks).toBe(1);
    expect(result.responseModels).toEqual(['claude-sonnet-4-5-20260929']);
  });

  it('opens the shared circuit after consecutive provider failures', async () => {
    const controller = new AbortController();
    const circuitBreaker = new ProviderFailureCircuitBreaker({
      maxConsecutiveProviderFailures: 2,
      abortController: controller,
    });
    const runSkill = vi.fn(async () => {
      throw new Error('Claude Code process exited with code 1');
    });
    vi.mocked(getRuntime).mockReturnValue({
      name: 'claude',
      runSkill,
      runAuxiliary: vi.fn(),
      runSynthesis: vi.fn(),
    } as unknown as Runtime);
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const onChunkComplete = vi.fn();
    const skill: SkillDefinition = {
      name: 'security-review',
      description: 'Security review.',
      prompt: 'Return findings as JSON.',
    };

    const result = await analyzeFile(
      skill,
      makePreparedFile(3),
      '/tmp/repo',
      {
        abortController: controller,
        circuitBreaker,
        concurrency: 1,
        retry: {
          maxRetries: 0,
          initialDelayMs: 1,
          backoffMultiplier: 1,
          maxDelayMs: 1,
        },
      },
      { onChunkComplete },
    );

    expect(runSkill).toHaveBeenCalledTimes(2);
    expect(controller.signal.aborted).toBe(true);
    expect(circuitBreaker.reason?.code).toBe('provider_unavailable');
    expect(result.failedHunks).toBe(2);
    expect(result.hunkFailures.map((failure) => failure.code)).toEqual([
      'provider_unavailable',
      'provider_unavailable',
    ]);
    expect(result.hunkFailures[1]!.message).toContain('Provider unavailable after 2 consecutive failures');
    expect(onChunkComplete).toHaveBeenCalledTimes(2);
    consoleSpy.mockRestore();
  });

  it('captures Warden-created Sentry spans for completed hunks when enabled', async () => {
    const runSkill = vi.fn(async () => startTracedSpan(
      {
        op: 'gen_ai.invoke_agent',
        name: 'invoke_agent security-review',
        attributes: {
          'gen_ai.operation.name': 'invoke_agent',
          'gen_ai.agent.name': 'security-review',
        },
      },
      () => {
        startTracedSpan(
          {
            op: 'fs.read',
            name: 'read package.json',
            attributes: { 'file.path': 'package.json' },
          },
          () => undefined,
        );
        return {
          result: {
            status: 'success',
            text: JSON.stringify({ findings: [] }),
            errors: [],
            usage: makeUsage(),
            responseId: 'resp-123',
            responseModel: 'claude-test',
            sessionId: 'session-123',
            durationMs: 1200,
            durationApiMs: 900,
            numTurns: 2,
          },
        };
      },
    ));
    vi.mocked(getRuntime).mockReturnValue({
      name: 'claude',
      runSkill,
      runAuxiliary: vi.fn(),
      runSynthesis: vi.fn(),
    } as unknown as Runtime);
    const onChunkComplete = vi.fn();
    const skill: SkillDefinition = {
      name: 'security-review',
      description: 'Security review.',
      prompt: 'Return findings as JSON.',
    };

    const result = await analyzeFile(
      skill,
      makePreparedFile(),
      '/tmp/repo',
      {
        runtime: 'claude',
        captureTraces: true,
      },
      { onChunkComplete },
    );

    const trace = result.traces?.[0];
    expect(trace).toEqual(expect.objectContaining({
      filename: 'src/example.ts',
      lineRange: '1',
      runtime: 'claude',
      status: 'success',
      responseId: 'resp-123',
      responseModel: 'claude-test',
      sessionId: 'session-123',
      durationMs: 1200,
      durationApiMs: 900,
      numTurns: 2,
      traceId: expect.any(String),
      spanId: expect.any(String),
      spans: expect.arrayContaining([
        expect.objectContaining({
          op: 'gen_ai.invoke_agent',
          name: 'invoke_agent security-review',
          traceId: expect.any(String),
          spanId: expect.any(String),
          attributes: expect.objectContaining({
            'gen_ai.operation.name': 'invoke_agent',
          }),
        }),
        expect.objectContaining({
          op: 'fs.read',
          name: 'read package.json',
          traceId: expect.any(String),
          spanId: expect.any(String),
          attributes: expect.objectContaining({
            'file.path': 'package.json',
          }),
        }),
      ]),
    }));
    expect(trace?.spans?.map((span) => span.traceId)).toEqual(
      expect.arrayContaining([trace?.traceId, trace?.traceId]),
    );
    expect(onChunkComplete).toHaveBeenCalledWith(expect.objectContaining({
      trace,
    }));
  });

  it('passes the hunk span to runtimes so runtime spans are captured in traces', async () => {
    const runSkill = vi.fn(async (request: Parameters<Runtime['runSkill']>[0]) => {
      expect(request.parentSpan).toBeDefined();
      return startTracedSpan(
        {
          op: 'gen_ai.invoke_agent',
          name: 'invoke_agent security-review',
          parentSpan: request.parentSpan,
          attributes: {
            'gen_ai.operation.name': 'invoke_agent',
            'gen_ai.agent.name': 'security-review',
          },
        },
        () => ({
          result: {
            status: 'success',
            text: JSON.stringify({ findings: [] }),
            errors: [],
            usage: makeUsage(),
            responseId: 'resp-parented',
            responseModel: 'claude-test',
            sessionId: 'session-parented',
            durationMs: 1200,
            numTurns: 1,
          },
        }),
      );
    });
    vi.mocked(getRuntime).mockReturnValue({
      name: 'claude',
      runSkill,
      runAuxiliary: vi.fn(),
      runSynthesis: vi.fn(),
    } as unknown as Runtime);

    const result = await analyzeFile(
      {
        name: 'security-review',
        description: 'Security review.',
        prompt: 'Return findings as JSON.',
      },
      makePreparedFile(),
      '/tmp/repo',
      {
        runtime: 'claude',
        captureTraces: true,
      },
    );

    const trace = result.traces?.[0];
    expect(trace?.spans).toEqual(expect.arrayContaining([
      expect.objectContaining({
        op: 'gen_ai.invoke_agent',
        parentSpanId: trace?.spanId,
        attributes: expect.objectContaining({
          'gen_ai.operation.name': 'invoke_agent',
        }),
      }),
    ]));
  });

  it('counts provider failures once per hunk after retries are exhausted', async () => {
    const controller = new AbortController();
    const circuitBreaker = new ProviderFailureCircuitBreaker({
      maxConsecutiveProviderFailures: 2,
      abortController: controller,
    });
    const runSkill = vi.fn(async () => {
      throw new APIError(
        529,
        { error: { type: 'overloaded_error', message: 'overloaded' } },
        'overloaded',
        undefined
      );
    });
    vi.mocked(getRuntime).mockReturnValue({
      name: 'claude',
      runSkill,
      runAuxiliary: vi.fn(),
      runSynthesis: vi.fn(),
    } as unknown as Runtime);
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const skill: SkillDefinition = {
      name: 'security-review',
      description: 'Security review.',
      prompt: 'Return findings as JSON.',
    };

    const result = await analyzeFile(
      skill,
      makePreparedFile(),
      '/tmp/repo',
      {
        abortController: controller,
        circuitBreaker,
        retry: {
          maxRetries: 2,
          initialDelayMs: 1,
          backoffMultiplier: 1,
          maxDelayMs: 1,
        },
      },
    );

    expect(runSkill).toHaveBeenCalledTimes(3);
    expect(controller.signal.aborted).toBe(false);
    expect(circuitBreaker.reason).toBeUndefined();
    expect(result.failedHunks).toBe(1);
    expect(result.hunkFailures[0]?.code).toBe('provider_unavailable');
    consoleSpy.mockRestore();
  });

  it('preserves non-circuit failure codes when another hunk opens the circuit', async () => {
    const controller = new AbortController();
    const circuitBreaker = new ProviderFailureCircuitBreaker({
      maxConsecutiveProviderFailures: 1,
      abortController: controller,
    });
    const runSkill = vi.fn(async () => {
      circuitBreaker.recordFailure('provider_unavailable', 'provider outage');
      return {
        result: {
          status: 'turn_limit',
          text: '',
          errors: ['max turns reached'],
          usage: makeUsage(),
        },
      };
    });
    vi.mocked(getRuntime).mockReturnValue({
      name: 'claude',
      runSkill,
      runAuxiliary: vi.fn(),
      runSynthesis: vi.fn(),
    } as unknown as Runtime);
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const skill: SkillDefinition = {
      name: 'security-review',
      description: 'Security review.',
      prompt: 'Return findings as JSON.',
    };

    const result = await analyzeFile(
      skill,
      makePreparedFile(),
      '/tmp/repo',
      {
        abortController: controller,
        circuitBreaker,
        retry: {
          maxRetries: 0,
          initialDelayMs: 1,
          backoffMultiplier: 1,
          maxDelayMs: 1,
        },
      },
    );

    expect(circuitBreaker.reason?.code).toBe('provider_unavailable');
    expect(result.failedHunks).toBe(1);
    expect(result.hunkFailures[0]?.code).toBe('max_turns');
    expect(result.hunkFailures[0]?.message).toContain('max turns reached');
    consoleSpy.mockRestore();
  });
});

describe('analyzeFile fallback model', () => {
  const PRIMARY = 'openrouter/x-ai/grok-4.5';
  const FALLBACK = 'openai/gpt-5.6-luna';
  const skill: SkillDefinition = {
    name: 'security-review',
    description: 'Security review.',
    prompt: 'Return findings as JSON.',
  };
  const noRetry = { maxRetries: 0, initialDelayMs: 1, backoffMultiplier: 1, maxDelayMs: 1 };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Mock a runtime where each model answers, or fails with `failure` (a provider error by default). */
  function mockModels(healthy: Record<string, boolean>, failure: 'provider_error' | 'output_limit' = 'provider_error') {
    const runSkill = vi.fn(async (request: SkillRunRequest) => {
      const model = request.options.model ?? '';
      return {
        result: healthy[model]
          ? { status: 'success', text: '{"findings":[]}', errors: [], usage: makeUsage(), responseModel: model }
          : { status: failure, text: '', errors: ['upstream failure'], usage: makeUsage() },
      };
    });
    vi.mocked(getRuntime).mockReturnValue({
      name: 'pi',
      runSkill,
      runAuxiliary: vi.fn(),
      runSynthesis: vi.fn(),
    } as unknown as Runtime);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    return () => runSkill.mock.calls.map(([request]) => request.options.model);
  }

  it('retries a hunk on the fallback model when the primary provider fails', async () => {
    const calledModels = mockModels({ [FALLBACK]: true });
    const circuitBreaker = new ProviderFailureCircuitBreaker({ abortController: new AbortController() });

    const result = await analyzeFile(skill, makePreparedFile(1), '/tmp/repo', {
      model: PRIMARY,
      fallbackModel: FALLBACK,
      circuitBreaker,
      concurrency: 1,
      retry: noRetry,
    });

    expect(calledModels()).toEqual([PRIMARY, FALLBACK]);
    expect(result.failedHunks).toBe(0);
    expect(result.responseModels).toEqual([FALLBACK]);
    expect(circuitBreaker.reason).toBeUndefined();
  });

  it('skips the primary for the rest of the run after repeated primary failures', async () => {
    const calledModels = mockModels({ [FALLBACK]: true });
    const circuitBreaker = new ProviderFailureCircuitBreaker({
      maxConsecutiveProviderFailures: 2,
      abortController: new AbortController(),
    });

    const result = await analyzeFile(skill, makePreparedFile(4), '/tmp/repo', {
      model: PRIMARY,
      fallbackModel: FALLBACK,
      circuitBreaker,
      concurrency: 1,
      retry: noRetry,
    });

    expect(calledModels()).toEqual([PRIMARY, FALLBACK, PRIMARY, FALLBACK, FALLBACK, FALLBACK]);
    expect(circuitBreaker.primaryUnavailable(PRIMARY)).toBe(true);
    expect(result.failedHunks).toBe(0);
  });

  it('stops the run when the fallback model also fails', async () => {
    const calledModels = mockModels({});
    const controller = new AbortController();
    const circuitBreaker = new ProviderFailureCircuitBreaker({
      maxConsecutiveProviderFailures: 2,
      abortController: controller,
    });

    const result = await analyzeFile(skill, makePreparedFile(3), '/tmp/repo', {
      model: PRIMARY,
      fallbackModel: FALLBACK,
      abortController: controller,
      circuitBreaker,
      concurrency: 1,
      retry: noRetry,
    });

    expect(calledModels()).toEqual([PRIMARY, FALLBACK, PRIMARY, FALLBACK]);
    expect(circuitBreaker.reason?.code).toBe('provider_unavailable');
    expect(controller.signal.aborted).toBe(true);
    expect(result.failedHunks).toBe(2);
  });

  it('retries an output-limited hunk on the fallback without counting a provider failure', async () => {
    const calledModels = mockModels({ [FALLBACK]: true }, 'output_limit');
    const circuitBreaker = new ProviderFailureCircuitBreaker({
      maxConsecutiveProviderFailures: 1,
      abortController: new AbortController(),
    });

    const result = await analyzeFile(skill, makePreparedFile(2), '/tmp/repo', {
      model: PRIMARY,
      fallbackModel: FALLBACK,
      circuitBreaker,
      concurrency: 1,
      retry: noRetry,
    });

    expect(calledModels()).toEqual([PRIMARY, FALLBACK, PRIMARY, FALLBACK]);
    expect(circuitBreaker.primaryUnavailable(PRIMARY)).toBe(false);
    expect(result.failedHunks).toBe(0);
  });

  it('stops the run on a provider budget cap without trying the fallback', async () => {
    const budgetError = '403: {"message":"Budget limit exceeded (daily limit). Contact your org admin. $5005.01 of $5000.00 used; resets 2026-11-25T00:00:00.000Z.","code":403}';
    const runSkill = vi.fn(async () => ({
      result: { status: 'provider_error', text: '', errors: [budgetError], usage: makeUsage() },
    }));
    vi.mocked(getRuntime).mockReturnValue({
      name: 'pi',
      runSkill,
      runAuxiliary: vi.fn(),
      runSynthesis: vi.fn(),
    } as unknown as Runtime);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const controller = new AbortController();
    const circuitBreaker = new ProviderFailureCircuitBreaker({ abortController: controller });

    const result = await analyzeFile(skill, makePreparedFile(3), '/tmp/repo', {
      model: PRIMARY,
      fallbackModel: FALLBACK,
      abortController: controller,
      circuitBreaker,
      concurrency: 1,
      retry: noRetry,
    });

    expect(runSkill).toHaveBeenCalledTimes(1);
    expect(controller.signal.aborted).toBe(true);
    expect(circuitBreaker.primaryUnavailable(PRIMARY)).toBe(false);
    expect(circuitBreaker.reason?.code).toBe('budget_exceeded');
    expect(circuitBreaker.reason?.message).toContain('Provider budget cap reached');
    expect(circuitBreaker.reason?.message).toContain('$5005.01 of $5000.00 used');
    expect(result.hunkFailures[0]?.code).toBe('budget_exceeded');
  });

  it('keeps the run going without the fallback when its credentials fail', async () => {
    const runSkill = vi.fn(async (request: SkillRunRequest) => (
      request.options.model === FALLBACK
        ? { authError: 'No API key for provider: openai' }
        : { result: { status: 'provider_error', text: '', errors: ['upstream failure'], usage: makeUsage() } }
    ));
    vi.mocked(getRuntime).mockReturnValue({
      name: 'pi',
      runSkill,
      runAuxiliary: vi.fn(),
      runSynthesis: vi.fn(),
    } as unknown as Runtime);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const controller = new AbortController();
    const circuitBreaker = new ProviderFailureCircuitBreaker({ abortController: controller });

    const result = await analyzeFile(skill, makePreparedFile(2), '/tmp/repo', {
      model: PRIMARY,
      fallbackModel: FALLBACK,
      abortController: controller,
      circuitBreaker,
      concurrency: 1,
      retry: noRetry,
    });

    expect(runSkill.mock.calls.map(([request]) => request.options.model)).toEqual([PRIMARY, FALLBACK, PRIMARY]);
    expect(circuitBreaker.fallbackAvailable).toBe(false);
    expect(circuitBreaker.reason).toBeUndefined();
    expect(controller.signal.aborted).toBe(false);
    expect(result.hunkFailures.map((failure) => failure.code)).toEqual(['provider_unavailable', 'provider_unavailable']);
  });

  it('keeps the primary result when the output-limit retry hits a provider failure', async () => {
    const runSkill = vi.fn(async (request: SkillRunRequest) => ({
      result: request.options.model === PRIMARY
        ? { status: 'output_limit', text: '', errors: ['max tokens'], usage: makeUsage() }
        : { status: 'provider_error', text: '', errors: ['upstream failure'], usage: makeUsage() },
    }));
    vi.mocked(getRuntime).mockReturnValue({
      name: 'pi',
      runSkill,
      runAuxiliary: vi.fn(),
      runSynthesis: vi.fn(),
    } as unknown as Runtime);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const controller = new AbortController();
    const circuitBreaker = new ProviderFailureCircuitBreaker({
      maxConsecutiveProviderFailures: 2,
      abortController: controller,
    });

    const result = await analyzeFile(skill, makePreparedFile(2), '/tmp/repo', {
      model: PRIMARY,
      fallbackModel: FALLBACK,
      abortController: controller,
      circuitBreaker,
      concurrency: 1,
      retry: noRetry,
    });

    expect(runSkill).toHaveBeenCalledTimes(4);
    expect(controller.signal.aborted).toBe(false);
    expect(circuitBreaker.reason).toBeUndefined();
    expect(result.hunkFailures.map((failure) => failure.code)).toEqual(['sdk_error', 'sdk_error']);
    expect(result.usage.inputTokens).toBe(makeUsage().inputTokens * 4);
  });

  it('surfaces a budget cap hit by the output-limit retry', async () => {
    const runSkill = vi.fn(async (request: SkillRunRequest) => ({
      result: request.options.model === PRIMARY
        ? { status: 'output_limit', text: '', errors: ['max tokens'], usage: makeUsage() }
        : { status: 'provider_error', text: '', errors: ['403: {"message":"Budget limit exceeded (daily limit)."}'], usage: makeUsage() },
    }));
    vi.mocked(getRuntime).mockReturnValue({
      name: 'pi',
      runSkill,
      runAuxiliary: vi.fn(),
      runSynthesis: vi.fn(),
    } as unknown as Runtime);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const controller = new AbortController();
    const circuitBreaker = new ProviderFailureCircuitBreaker({ abortController: controller });

    const result = await analyzeFile(skill, makePreparedFile(1), '/tmp/repo', {
      model: PRIMARY,
      fallbackModel: FALLBACK,
      abortController: controller,
      circuitBreaker,
      concurrency: 1,
      retry: noRetry,
    });

    expect(circuitBreaker.reason?.code).toBe('budget_exceeded');
    expect(result.hunkFailures[0]?.code).toBe('budget_exceeded');
  });

  it('tracks primary failures per model', async () => {
    const OTHER = 'anthropic/claude-sonnet-4-6';
    const calledModels = mockModels({ [FALLBACK]: true, [OTHER]: true });
    const circuitBreaker = new ProviderFailureCircuitBreaker({
      maxConsecutiveProviderFailures: 1,
      abortController: new AbortController(),
    });
    const options = { fallbackModel: FALLBACK, circuitBreaker, concurrency: 1, retry: noRetry };

    await analyzeFile(skill, makePreparedFile(1), '/tmp/repo', { ...options, model: PRIMARY });
    await analyzeFile(skill, makePreparedFile(1), '/tmp/repo', { ...options, model: OTHER });

    expect(calledModels()).toEqual([PRIMARY, FALLBACK, OTHER]);
    expect(circuitBreaker.primaryUnavailable(PRIMARY)).toBe(true);
    expect(circuitBreaker.primaryUnavailable(OTHER)).toBe(false);
  });

  it('retries a stalled primary call on the fallback', async () => {
    const runSkill = vi.fn(async (request: SkillRunRequest) => {
      if (request.options.model === PRIMARY) throw new Error('Pi runtime timed out after 600000ms');
      return { result: { status: 'success', text: '{"findings":[]}', errors: [], usage: makeUsage(), responseModel: FALLBACK } };
    });
    vi.mocked(getRuntime).mockReturnValue({
      name: 'pi',
      runSkill,
      runAuxiliary: vi.fn(),
      runSynthesis: vi.fn(),
    } as unknown as Runtime);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await analyzeFile(skill, makePreparedFile(1), '/tmp/repo', {
      model: PRIMARY,
      fallbackModel: FALLBACK,
      circuitBreaker: new ProviderFailureCircuitBreaker({ abortController: new AbortController() }),
      concurrency: 1,
      retry: noRetry,
    });

    expect(runSkill).toHaveBeenCalledTimes(2);
    expect(result.failedHunks).toBe(0);
    expect(result.responseModels).toEqual([FALLBACK]);
  });

  it('keeps the primary when it recovers before the failure limit', async () => {
    const healthy: Record<string, boolean> = { [FALLBACK]: true };
    const calledModels = mockModels(healthy);
    const circuitBreaker = new ProviderFailureCircuitBreaker({
      maxConsecutiveProviderFailures: 2,
      abortController: new AbortController(),
    });
    const options = {
      model: PRIMARY,
      fallbackModel: FALLBACK,
      circuitBreaker,
      concurrency: 1,
      retry: noRetry,
    };

    await analyzeFile(skill, makePreparedFile(1), '/tmp/repo', options);
    healthy[PRIMARY] = true;
    await analyzeFile(skill, makePreparedFile(1), '/tmp/repo', options);
    healthy[PRIMARY] = false;
    await analyzeFile(skill, makePreparedFile(1), '/tmp/repo', options);

    expect(calledModels()).toEqual([PRIMARY, FALLBACK, PRIMARY, PRIMARY, FALLBACK]);
    expect(circuitBreaker.primaryUnavailable(PRIMARY)).toBe(false);
  });
});

describe('runSkill', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('cancels in-flight and queued hunks after an authentication failure', async () => {
    let invocation = 0;
    let markSecondStarted: () => void;
    const secondStarted = new Promise<void>((resolve) => {
      markSecondStarted = resolve;
    });
    const controllers = new Set<AbortController>();
    const runSkillMock = vi.fn(async (request: SkillRunRequest) => {
      const controller = request.options.abortController;
      expect(controller).toBeInstanceOf(AbortController);
      controllers.add(controller!);

      const currentInvocation = invocation++;
      if (currentInvocation === 0) {
        await secondStarted;
        throw new WardenAuthenticationError('bad credentials', { runtime: 'pi' });
      }

      markSecondStarted!();
      await new Promise<never>((_resolve, reject) => {
        controller!.signal.addEventListener('abort', () => reject(makeAbortError()), { once: true });
      });
    });
    vi.mocked(getRuntime).mockReturnValue({
      name: 'pi',
      runSkill: runSkillMock,
      runAuxiliary: vi.fn(),
      runSynthesis: vi.fn(),
    } as unknown as Runtime);

    await expect(runSkill(
      {
        name: 'security-review',
        description: 'Security review.',
        prompt: 'Return findings as JSON.',
      },
      makeContextWithThreeHunks(),
      { runtime: 'pi', concurrency: 2, verifyFindings: false },
    )).rejects.toBeInstanceOf(WardenAuthenticationError);

    expect(runSkillMock).toHaveBeenCalledTimes(2);
    expect(controllers.size).toBe(1);
    expect([...controllers][0]!.signal.aborted).toBe(true);
  });

  it('reports all-extraction failures without authentication guidance', async () => {
    vi.mocked(getRuntime).mockReturnValue({
      name: 'pi',
      runSkill: vi.fn().mockResolvedValue({
        result: {
          status: 'success',
          text: 'No security issues found.',
          errors: [],
          usage: makeUsage(),
        },
      }),
      runAuxiliary: vi.fn().mockResolvedValue({
        success: false,
        error: 'malformed tool call',
      }),
      runSynthesis: vi.fn(),
    } as unknown as Runtime);

    await expect(runSkill(
      {
        name: 'security-review',
        description: 'Security review.',
        prompt: 'Return findings as JSON.',
      },
      makeContextWithOneHunk(),
      { runtime: 'pi', verifyFindings: false },
    )).rejects.toMatchObject({
      code: 'extraction_llm_failed',
      message: expect.not.stringContaining('authentication'),
      hunkFailures: [expect.objectContaining({
        type: 'extraction',
        code: 'extraction_llm_failed',
      })],
    });
  });

  it('records runtime on reports with no hunks to analyze', async () => {
    const context = makeContextWithOneHunk();
    const report = await runSkill(
      {
        name: 'security-review',
        description: 'Security review.',
        prompt: 'Return findings as JSON.',
      },
      {
        ...context,
        pullRequest: {
          ...context.pullRequest!,
          files: [],
        },
      },
      { runtime: 'pi' },
    );

    expect(report.summary).toBe('No code changes to analyze');
    expect(report.runtime).toBe('pi');
  });

  it('shares hunk concurrency across files and reports the active file lifecycle', async () => {
    const releases: (() => void)[] = [];
    let active = 0;
    let maxActive = 0;
    const runSkillMock = vi.fn(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => {
        releases.push(() => {
          active--;
          resolve();
        });
      });
      return {
        result: {
          status: 'success' as const,
          text: JSON.stringify({ findings: [] }),
          errors: [],
          usage: makeUsage(),
        },
      };
    });
    vi.mocked(getRuntime).mockReturnValue({
      name: 'pi',
      runSkill: runSkillMock,
      runAuxiliary: vi.fn(),
      runSynthesis: vi.fn(),
    } as unknown as Runtime);
    const context = makeContextWithOneHunk();
    const firstFile = context.pullRequest!.files[0]!;
    context.pullRequest!.files = [
      firstFile,
      { ...firstFile, filename: 'src/other.ts' },
    ];
    const startedFiles: string[] = [];
    const completedFiles: string[] = [];

    const report = runSkill(
      {
        name: 'security-review',
        description: 'Security review.',
        prompt: 'Return findings as JSON.',
      },
      context,
      {
        runtime: 'pi',
        concurrency: 1,
        verifyFindings: false,
        callbacks: {
          onFileStart: (filename) => startedFiles.push(filename),
          onFileComplete: (filename) => completedFiles.push(filename),
        },
      },
    );

    await vi.waitFor(() => expect(runSkillMock).toHaveBeenCalledTimes(1));
    expect(startedFiles).toEqual(['src/example.ts']);
    expect(completedFiles).toEqual([]);
    releases.shift()!();
    await vi.waitFor(() => expect(runSkillMock).toHaveBeenCalledTimes(2));
    releases.shift()!();
    await report;

    expect(maxActive).toBe(1);
    expect(startedFiles).toEqual(['src/example.ts', 'src/other.ts']);
    expect(completedFiles).toEqual(['src/example.ts', 'src/other.ts']);
  });

  it('reports the model that actually answered when no model override is configured', async () => {
    const runSkillMock = vi.fn().mockResolvedValue({
      result: {
        status: 'success',
        text: JSON.stringify({ findings: [] }),
        errors: [],
        usage: makeUsage(),
        responseModel: 'claude-sonnet-4-5-20260929',
      },
    });
    vi.mocked(getRuntime).mockReturnValue({
      name: 'claude',
      runSkill: runSkillMock,
      runAuxiliary: vi.fn(),
      runSynthesis: vi.fn(),
    } as unknown as Runtime);

    const report = await runSkill(
      {
        name: 'security-review',
        description: 'Security review.',
        prompt: 'Return findings as JSON.',
      },
      makeContextWithOneHunk(),
      {},
    );

    expect(report.model).toBe('claude-sonnet-4-5-20260929');
  });

  it('falls back to the configured model when hunks report different response models', async () => {
    const runSkillMock = vi.fn()
      .mockResolvedValueOnce({
        result: {
          status: 'success',
          text: JSON.stringify({ findings: [] }),
          errors: [],
          usage: makeUsage(),
          responseModel: 'claude-sonnet-4-5-20260929',
        },
      })
      .mockResolvedValueOnce({
        result: {
          status: 'success',
          text: JSON.stringify({ findings: [] }),
          errors: [],
          usage: makeUsage(),
          responseModel: 'claude-opus-4-8-20260601',
        },
      });
    vi.mocked(getRuntime).mockReturnValue({
      name: 'claude',
      runSkill: runSkillMock,
      runAuxiliary: vi.fn(),
      runSynthesis: vi.fn(),
    } as unknown as Runtime);

    const report = await runSkill(
      {
        name: 'security-review',
        description: 'Security review.',
        prompt: 'Return findings as JSON.',
      },
      makeContextWithTwoHunks(),
      { model: 'configured-alias' },
    );

    expect(report.model).toBe('configured-alias');
  });

  it('attributes each skill its own response model when multiple skills run concurrently', async () => {
    const modelBySkill: Record<string, string> = {
      'skill-a': 'model-a',
      'skill-b': 'model-b',
      'skill-c': 'model-c',
    };
    const runSkillMock = vi.fn(async ({ skillName }: { skillName: string }) => ({
      result: {
        status: 'success',
        text: JSON.stringify({ findings: [] }),
        errors: [],
        usage: makeUsage(),
        responseModel: modelBySkill[skillName],
      },
    }));
    vi.mocked(getRuntime).mockReturnValue({
      name: 'claude',
      runSkill: runSkillMock,
      runAuxiliary: vi.fn(),
      runSynthesis: vi.fn(),
    } as unknown as Runtime);

    const [reportA, reportB, reportC] = await Promise.all(
      Object.keys(modelBySkill).map((skillName) =>
        runSkill(
          { name: skillName, description: `${skillName} description.`, prompt: 'Return findings as JSON.' },
          makeContextWithOneHunk(),
          {},
        )
      )
    );

    expect(reportA!.skill).toBe('skill-a');
    expect(reportA!.model).toBe('model-a');
    expect(reportB!.skill).toBe('skill-b');
    expect(reportB!.model).toBe('model-b');
    expect(reportC!.skill).toBe('skill-c');
    expect(reportC!.model).toBe('model-c');
  });

  it('preserves candidate findings when verification is interrupted', async () => {
    const controller = new AbortController();
    const runSkillMock = vi.fn()
      .mockResolvedValueOnce({
        result: {
          status: 'success',
          text: JSON.stringify({
            findings: [makeFinding(10, 'candidate-finding')],
          }),
          errors: [],
          usage: makeUsage(),
        },
      })
      .mockImplementationOnce(async () => {
        controller.abort();
        throw makeAbortError();
      });
    vi.mocked(getRuntime).mockReturnValue({
      name: 'claude',
      runSkill: runSkillMock,
      runAuxiliary: vi.fn(),
      runSynthesis: vi.fn(),
    } as unknown as Runtime);

    const report = await runSkill(
      {
        name: 'security-review',
        description: 'Security review.',
        prompt: 'Return findings as JSON.',
      },
      makeContextWithOneHunk(),
      { abortController: controller },
    );

    expect(runSkillMock).toHaveBeenCalledTimes(2);
    expect(report.findings).toEqual([
      expect.objectContaining({
        title: 'Finding at line 10',
        location: { path: 'src/example.ts', startLine: 10 },
      }),
    ]);
    expect(report.files?.[0]?.findings).toBe(1);
  });

  it('preserves partial findings when the shared circuit opens mid-run', async () => {
    const controller = new AbortController();
    const circuitBreaker = new ProviderFailureCircuitBreaker({
      maxConsecutiveProviderFailures: 2,
      abortController: controller,
    });
    const runSkillMock = vi.fn()
      .mockResolvedValueOnce({
        result: {
          status: 'success',
          text: JSON.stringify({
            findings: [makeFinding(10, 'first-finding')],
          }),
          errors: [],
          usage: makeUsage(),
        },
      })
      .mockRejectedValue(new Error('Claude Code process exited with code 1'));
    vi.mocked(getRuntime).mockReturnValue({
      name: 'claude',
      runSkill: runSkillMock,
      runAuxiliary: vi.fn(),
      runSynthesis: vi.fn(),
    } as unknown as Runtime);
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const report = await runSkill(
      {
        name: 'security-review',
        description: 'Security review.',
        prompt: 'Return findings as JSON.',
      },
      makeContextWithThreeHunks(),
      {
        abortController: controller,
        circuitBreaker,
        retry: {
          maxRetries: 0,
          initialDelayMs: 1,
          backoffMultiplier: 1,
          maxDelayMs: 1,
        },
        verifyFindings: false,
      },
    );

    expect(runSkillMock).toHaveBeenCalledTimes(3);
    expect(circuitBreaker.reason?.code).toBe('provider_unavailable');
    expect(circuitBreaker.reason?.providerContext).toMatchObject({
      status: 'provider_error',
    });
    expect(report.findings).toEqual([
      expect.objectContaining({
        title: 'Finding at line 10',
        location: { path: 'src/example.ts', startLine: 10 },
      }),
    ]);
    expect(report.failedHunks).toBe(2);
    expect(report.hunkFailures?.map((failure) => failure.code)).toEqual([
      'provider_unavailable',
      'provider_unavailable',
    ]);
    expect(report.error).toBeUndefined();
    consoleSpy.mockRestore();
  });

  it('ignores unrelated circuit state when this skill completed without failures', async () => {
    const circuitBreaker = new ProviderFailureCircuitBreaker({
      maxConsecutiveProviderFailures: 1,
    });
    const successResult = {
      result: {
        status: 'success',
        text: JSON.stringify({ findings: [] }),
        errors: [],
        usage: makeUsage(),
      },
    };
    const runSkillMock = vi.fn()
      .mockResolvedValueOnce(successResult)
      .mockImplementationOnce(async () => {
        circuitBreaker.recordFailure('provider_unavailable', 'temporary outage');
        return successResult;
      });
    vi.mocked(getRuntime).mockReturnValue({
      name: 'claude',
      runSkill: runSkillMock,
      runAuxiliary: vi.fn(),
      runSynthesis: vi.fn(),
    } as unknown as Runtime);

    const report = await runSkill(
      {
        name: 'security-review',
        description: 'Security review.',
        prompt: 'Return findings as JSON.',
      },
      makeContextWithTwoHunks(),
      {
        circuitBreaker,
        verifyFindings: false,
      },
    );

    expect(runSkillMock).toHaveBeenCalledTimes(2);
    expect(report.findings).toEqual([]);
    expect(report.failedHunks).toBeUndefined();
    expect(report.failedExtractions).toBeUndefined();
    expect(report.error).toBeUndefined();
  });

  it('attaches provider context recorded by this skill run', async () => {
    const circuitBreaker = new ProviderFailureCircuitBreaker({
      maxConsecutiveProviderFailures: 1,
    });
    const runSkillMock = vi.fn().mockResolvedValue({
      result: {
        status: 'provider_error',
        text: '',
        errors: ['provider outage'],
        usage: makeUsage(),
        responseProvider: 'openai',
        responseId: 'req_123',
        responseModel: 'gpt-test-2026',
      },
    });
    vi.mocked(getRuntime).mockReturnValue({
      name: 'pi',
      runSkill: runSkillMock,
      runAuxiliary: vi.fn(),
      runSynthesis: vi.fn(),
    } as unknown as Runtime);

    let thrown: unknown;
    try {
      await runSkill(
        {
          name: 'security-review',
          description: 'Security review.',
          prompt: 'Return findings as JSON.',
        },
        makeContextWithOneHunk(),
        {
          circuitBreaker,
          retry: {
            maxRetries: 0,
            initialDelayMs: 1,
            backoffMultiplier: 1,
            maxDelayMs: 1,
          },
          verifyFindings: false,
        },
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(SkillRunnerError);
    expect(thrown).toMatchObject({ code: 'provider_unavailable' });
    expect((thrown as SkillRunnerError).providerContext).toEqual({
      runtime: 'pi',
      provider: 'openai',
      model: 'gpt-test-2026',
      status: 'provider_error',
      responseId: 'req_123',
      attempts: 1,
      message: 'provider outage',
    });
  });

  it('does not attach provider context from another skill run sharing the circuit breaker', async () => {
    const circuitBreaker = new ProviderFailureCircuitBreaker({
      maxConsecutiveProviderFailures: 1,
    });
    circuitBreaker.recordFailure(
      'provider_unavailable',
      'provider outage',
      {
        runtime: 'pi',
        provider: 'openrouter',
        model: 'openrouter/anthropic/claude-sonnet-4',
        status: 'provider_error',
        message: 'provider outage',
      },
      {},
    );
    const runSkillMock = vi.fn().mockResolvedValue({
      result: {
        status: 'provider_error',
        text: '',
        errors: ['provider outage'],
        usage: makeUsage(),
      },
    });
    vi.mocked(getRuntime).mockReturnValue({
      name: 'pi',
      runSkill: runSkillMock,
      runAuxiliary: vi.fn(),
      runSynthesis: vi.fn(),
    } as unknown as Runtime);

    let thrown: unknown;
    try {
      await runSkill(
        {
          name: 'later-skill',
          description: 'Later skill.',
          prompt: 'Return findings as JSON.',
        },
        makeContextWithOneHunk(),
        {
          circuitBreaker,
          retry: {
            maxRetries: 0,
            initialDelayMs: 1,
            backoffMultiplier: 1,
            maxDelayMs: 1,
          },
          verifyFindings: false,
        },
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(SkillRunnerError);
    expect(thrown).toMatchObject({ code: 'provider_unavailable' });
    expect((thrown as SkillRunnerError).providerContext).toBeUndefined();
    expect(runSkillMock).not.toHaveBeenCalled();
  });

  it('includes Warden-created Sentry spans on SkillReport when trace capture is enabled', async () => {
    const runSkillMock = vi.fn(async () => startTracedSpan(
      {
        op: 'gen_ai.invoke_agent',
        name: 'invoke_agent security-review',
        attributes: {
          'gen_ai.operation.name': 'invoke_agent',
          'gen_ai.agent.name': 'security-review',
        },
      },
      () => ({
        result: {
          status: 'success',
          text: JSON.stringify({ findings: [] }),
          errors: [],
          usage: makeUsage(),
          responseId: 'resp-report',
          responseModel: 'claude-report',
          sessionId: 'session-report',
          durationMs: 500,
          numTurns: 1,
        },
      }),
    ));
    vi.mocked(getRuntime).mockReturnValue({
      name: 'claude',
      runSkill: runSkillMock,
      runAuxiliary: vi.fn(),
      runSynthesis: vi.fn(),
    } as unknown as Runtime);

    const report = await runSkill(
      {
        name: 'security-review',
        description: 'Security review.',
        prompt: 'Return findings as JSON.',
      },
      makeContextWithOneHunk(),
      {
        runtime: 'claude',
        captureTraces: true,
        postProcessFindings: false,
      },
    );

    const trace = report.traces?.[0];
    expect(trace).toEqual(expect.objectContaining({
      filename: 'src/example.ts',
      lineRange: '10',
      runtime: 'claude',
      status: 'success',
      responseId: 'resp-report',
      responseModel: 'claude-report',
      sessionId: 'session-report',
      durationMs: 500,
      numTurns: 1,
      traceId: expect.any(String),
      spanId: expect.any(String),
      spans: expect.arrayContaining([
        expect.objectContaining({
          op: 'gen_ai.invoke_agent',
          traceId: expect.any(String),
          spanId: expect.any(String),
          attributes: expect.objectContaining({
            'gen_ai.operation.name': 'invoke_agent',
          }),
        }),
      ]),
    }));
    expect(trace?.spans?.[0]?.traceId).toBe(trace?.traceId);
  });

  it('classifies mixed provider and extraction failures as provider unavailable', async () => {
    const runSkillMock = vi.fn()
      .mockResolvedValueOnce({
        result: {
          status: 'provider_error',
          text: '',
          errors: ['provider overloaded'],
          usage: makeUsage(),
        },
      })
      .mockResolvedValueOnce({
        result: {
          status: 'success',
          text: 'not json',
          errors: [],
          usage: makeUsage(),
        },
      });
    vi.mocked(getRuntime).mockReturnValue({
      name: 'claude',
      runSkill: runSkillMock,
      runAuxiliary: vi.fn(),
      runSynthesis: vi.fn(),
    } as unknown as Runtime);
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(runSkill(
      {
        name: 'security-review',
        description: 'Security review.',
        prompt: 'Return findings as JSON.',
      },
      makeContextWithTwoHunks(),
      {
        retry: {
          maxRetries: 0,
          initialDelayMs: 1,
          backoffMultiplier: 1,
          maxDelayMs: 1,
        },
        verifyFindings: false,
      },
    )).rejects.toMatchObject({ code: 'provider_unavailable' });
    expect(runSkillMock).toHaveBeenCalledTimes(2);
    consoleSpy.mockRestore();
  });
});
