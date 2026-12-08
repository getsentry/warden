import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { JudgeContext } from 'vitest-evals';
import { getHarnessRunFromError, toJsonValue, type JsonValue } from 'vitest-evals/harness';
import { createWardenEvalHarness, createWardenEvalJudge } from './harness.js';
import { runJudge } from './judge.js';
import { runEvalSkill } from './runner.js';
import { DEFAULT_EVAL_MODEL, DEFAULT_EVAL_RUNTIME } from './types.js';
import type { EvalMeta } from './types.js';
import { SkillRunnerError, type Finding, type SkillReport, type UsageStats } from '@sentry/warden';
import { Sentry } from '../../warden/src/sentry.js';
import { runConversationId } from '../../warden/src/sentry-trace.js';

vi.mock('./judge.js', () => ({
  runJudge: vi.fn(),
}));

vi.mock('./runner.js', () => ({
  runEvalSkill: vi.fn(),
}));

const sentryEnabled = vi.hoisted(() => ({ value: false }));
vi.mock('../../warden/src/sentry.js', async (importOriginal) => ({
  ...await importOriginal<object>(),
  isSentryEnabled: () => sentryEnabled.value,
}));

const mockedRunJudge = vi.mocked(runJudge);

function emptyUsage(): UsageStats {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheCreation5mInputTokens: 0,
    cacheCreation1hInputTokens: 0,
    webSearchRequests: 0,
    costUSD: 0,
  };
}

function makeMeta(overrides: Partial<EvalMeta> = {}): EvalMeta {
  return {
    name: 'optional-assertion',
    category: 'code-review',
    skillName: 'code-review',
    given: 'an eval with an optional assertion',
    skillPath: '/path/to/skills/code-review/SKILL.md',
    filePaths: ['/path/to/fixtures/harness.ts'],
    model: DEFAULT_EVAL_MODEL,
    runtime: DEFAULT_EVAL_RUNTIME,
    should_find: [{ finding: 'required issue', required: true }],
    should_not_find: [],
    ...overrides,
  };
}

function makeFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: 'finding-1',
    severity: 'low',
    confidence: 'medium',
    title: 'Required issue',
    description: 'The required issue was found.',
    ...overrides,
  };
}

function makeJudgeContext(
  meta: EvalMeta,
  findings: Finding[],
  findingTurns?: (number | null)[],
): JudgeContext<EvalMeta, JsonValue> {
  const output = toJsonValue({
    name: `${meta.category}/${meta.name}`,
    summary: 'Found one issue.',
    skill: 'code-review',
    findings,
    findingTurns,
  })!;

  return {
    input: meta,
    output,
    toolCalls: [],
    metadata: {},
    run: {
      output,
      session: { messages: [] },
      usage: {},
      errors: [],
    },
    session: { messages: [] },
    harness: undefined,
  };
}

describe('createWardenEvalJudge', () => {
  beforeEach(() => {
    mockedRunJudge.mockReset();
  });

  it('does not include optional should_find misses in passing rationale', async () => {
    const meta = makeMeta({
      should_find: [
        { finding: 'required issue', required: true },
        { finding: 'optional extra issue', required: false },
      ],
    });
    const findings = [makeFinding()];
    mockedRunJudge.mockResolvedValue({
      response: {
        expectations: [
          { met: true, matchedFindingIndex: 0, reasoning: 'found' },
          { met: false, matchedFindingIndex: null, reasoning: 'not found' },
        ],
        antiExpectations: [],
        findings: [],
      },
      usage: emptyUsage(),
    });

    const judge = createWardenEvalJudge({ apiKey: 'test-key', model: 'anthropic/claude-sonnet-4-6' });
    const result = await judge.assess(makeJudgeContext(meta, findings));

    expect(result.score).toBe(1);
    expect(result.metadata?.rationale).toBe('All eval assertions passed.');
  });

  it('explains required severity failures without a matched finding index', async () => {
    const meta = makeMeta({
      should_find: [{ finding: 'required issue', severity: 'low', required: true }],
    });
    mockedRunJudge.mockResolvedValue({
      response: {
        expectations: [
          { met: true, matchedFindingIndex: null, reasoning: 'found without index' },
        ],
        antiExpectations: [],
        findings: [],
      },
      usage: emptyUsage(),
    });

    const judge = createWardenEvalJudge({ apiKey: 'test-key', model: 'anthropic/claude-sonnet-4-6' });
    const result = await judge.assess(makeJudgeContext(meta, [makeFinding()]));

    expect(result.score).toBe(0);
    expect(result.metadata?.rationale).toBe(
      'should_find[0] severity could not be checked: no matched finding'
    );
  });

  it('counts findings that match no expected bug', async () => {
    const meta = makeMeta({ should_find: [{ finding: 'required issue', required: true }] });
    const findings = [makeFinding(), { ...makeFinding(), title: 'Unrelated style nit' }];
    mockedRunJudge.mockResolvedValue({
      response: {
        expectations: [{ met: true, matchedFindingIndex: 0, reasoning: 'found' }],
        antiExpectations: [],
        findings: [
          { matchedExpectationIndex: 0, reasoning: 'the bug' },
          { matchedExpectationIndex: null, reasoning: 'not the bug' },
        ],
      },
      usage: emptyUsage(),
    });

    const judge = createWardenEvalJudge({ apiKey: 'test-key', model: 'anthropic/claude-sonnet-4-6' });
    const result = await judge.assess(makeJudgeContext(meta, findings));

    expect(result.score).toBe(1);
    expect(result.metadata).toMatchObject({
      unmatchedFindings: 1,
      unmatchedFindingTitles: ['Unrelated style nit'],
      precision: 0.5,
    });
  });

  it('reports the turns behind the finding that met each expected bug', async () => {
    const meta = makeMeta({
      should_find: [
        { finding: 'required issue', required: true },
        { finding: 'optional issue', required: false },
      ],
    });
    mockedRunJudge.mockResolvedValue({
      response: {
        expectations: [
          { met: true, matchedFindingIndex: 1, reasoning: 'found' },
          { met: false, matchedFindingIndex: null, reasoning: 'missed' },
        ],
        antiExpectations: [],
        findings: [],
      },
      usage: emptyUsage(),
    });

    const judge = createWardenEvalJudge({ apiKey: 'test-key', model: 'anthropic/claude-sonnet-4-6' });
    const result = await judge.assess(makeJudgeContext(meta, [makeFinding(), makeFinding()], [4, 37]));

    expect(result.metadata).toMatchObject({ matchedFindingTurns: [37, null] });
  });

  it('leaves the unmatched count unknown without a verdict per finding', async () => {
    const meta = makeMeta({ should_find: [{ finding: 'required issue', required: true }] });
    mockedRunJudge.mockResolvedValue({
      response: {
        expectations: [{ met: true, matchedFindingIndex: 0, reasoning: 'found' }],
        antiExpectations: [],
        findings: [],
      },
      usage: emptyUsage(),
    });

    const judge = createWardenEvalJudge({ apiKey: 'test-key', model: 'anthropic/claude-sonnet-4-6' });
    const result = await judge.assess(makeJudgeContext(meta, [makeFinding()]));

    expect(result.metadata).toMatchObject({ unmatchedFindings: null, unmatchedFindingTitles: null, precision: null });
  });

  it('fails when the judge fails even if all should_find assertions are optional', async () => {
    const meta = makeMeta({
      should_find: [{ finding: 'optional issue', required: false }],
      should_not_find: ['style-only feedback'],
    });
    mockedRunJudge.mockResolvedValue({
      response: {
        expectations: [
          { met: false, matchedFindingIndex: null, reasoning: 'judge failed' },
        ],
        antiExpectations: [
          { violated: false, violatingFindingIndex: null, reasoning: 'judge failed' },
        ],
        findings: [],
      },
      usage: emptyUsage(),
      error: 'No JSON found in judge response',
    });

    const judge = createWardenEvalJudge({ apiKey: 'test-key', model: 'anthropic/claude-sonnet-4-6' });
    const result = await judge.assess(makeJudgeContext(meta, [makeFinding()]));

    expect(result.score).toBe(0);
    expect(result.metadata?.rationale).toBe('Judge failed: No JSON found in judge response');
  });
});

describe('createWardenEvalHarness', () => {
  it('gives every agent span of a case one conversation id and reports it', async () => {
    sentryEnabled.value = true;
    // A DSN turns on the SDK's integrations, such as the one that applies the scope's conversation id.
    Sentry.init({
      dsn: 'https://key@o1.ingest.us.sentry.io/1',
      tracesSampleRate: 1,
      transport: () => ({ send: async () => ({}), flush: async () => true }),
    });
    const seen: unknown[] = [];
    vi.mocked(runEvalSkill).mockImplementationOnce(async (meta) => {
      // Two hunks of one case, each with its own runtime session.
      for (const sessionId of ['session-1', 'session-2']) {
        Sentry.startSpan({ op: 'gen_ai.chat', name: 'chat' }, (span) => {
          seen.push(Sentry.spanToJSON(span).attributes?.['gen_ai.conversation.id'], runConversationId(sessionId));
        });
      }
      const report: SkillReport = { skill: 'code-review', summary: '', findings: [], usage: emptyUsage() };
      return { name: meta.name, meta, report, logs: [], durationMs: 1 };
    });
    const harness = createWardenEvalHarness({ apiKey: 'key' });

    const run = await harness.run(makeMeta(), { metadata: {} } as never).finally(async () => {
      sentryEnabled.value = false;
      await Sentry.close(0);
    });

    const conversationId = (run.artifacts as { conversationId?: string } | undefined)?.conversationId;
    expect(conversationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(seen).toEqual([conversationId, conversationId, conversationId, conversationId]);
  });

  it('reports case metadata as an artifact, including when the run fails', async () => {
    const meta = makeMeta({ metadata: { tier: 'must_have' } });
    vi.mocked(runEvalSkill).mockImplementationOnce(async (runMeta) => {
      const report: SkillReport = { skill: 'code-review', summary: '', findings: [], usage: emptyUsage() };
      return { name: runMeta.name, meta: runMeta, report, logs: [], durationMs: 1 };
    });
    vi.mocked(runEvalSkill).mockRejectedValueOnce(new Error('boom'));
    const harness = createWardenEvalHarness({ apiKey: 'key' });

    const run = await harness.run(meta, { metadata: {} } as never);
    const thrown = await harness.run(meta, { metadata: {} } as never).catch((caught: unknown) => caught);

    expect(run.artifacts).toMatchObject({ metadata: { tier: 'must_have' } });
    expect(getHarnessRunFromError(thrown)?.artifacts).toEqual({ metadata: { tier: 'must_have' } });
  });

  it('reports the turns of the hunk behind each finding', async () => {
    const trace = (filename: string, lineRange: string, numTurns?: number) =>
      ({ filename, lineRange, runtime: 'pi' as const, status: 'success', numTurns });
    vi.mocked(runEvalSkill).mockImplementationOnce(async (meta) => {
      const report: SkillReport = {
        skill: 'code-review',
        summary: '',
        findings: [
          makeFinding({ location: { path: 'src/a.ts', startLine: 15 } }),
          makeFinding({ location: { path: 'src/a.ts', startLine: 40 } }),
          makeFinding({ location: { path: 'src/b.ts', startLine: 7 } }),
          makeFinding(),
        ],
        usage: emptyUsage(),
        traces: [trace('src/a.ts', '10-20', 12), trace('src/a.ts', '40', 31), trace('src/b.ts', '1-9')],
      };
      return { name: meta.name, meta, report, logs: [], durationMs: 1 };
    });
    const harness = createWardenEvalHarness({ apiKey: 'key' });

    const run = await harness.run(makeMeta(), { metadata: {} } as never);

    expect(run.output).toMatchObject({ findingTurns: [12, 31, null, null] });
  });

  it('reports the reviewed files, and how many files the case should skip got a review', async () => {
    const trace = (filename: string) => ({ filename, lineRange: '1-5', runtime: 'pi' as const, status: 'success' });
    vi.mocked(runEvalSkill).mockImplementationOnce(async (meta) => {
      const report: SkillReport = {
        skill: 'code-review',
        summary: '',
        findings: [],
        usage: emptyUsage(),
        traces: [trace('case/src/a.ts'), trace('case/third_party/lib.js'), trace('case/src/a.ts')],
      };
      return { name: meta.name, meta, report, logs: [], durationMs: 1 };
    });
    const harness = createWardenEvalHarness({ apiKey: 'key' });
    const meta = makeMeta({ metadata: { origin: 'synthetic' }, should_skip: ['case/third_party/lib.js', 'case/bun.lock'] });

    const run = await harness.run(meta, { metadata: {} } as never);

    expect(run.output).toMatchObject({ reviewedFiles: ['case/src/a.ts', 'case/third_party/lib.js'] });
    expect(run.artifacts).toMatchObject({
      metadata: { origin: 'synthetic', skippable_files: 2, skippable_files_reviewed: 1 },
    });
  });

  it('keeps per-hunk traces when the run fails', async () => {
    const error = new SkillRunnerError('All 1 chunk failed to analyze', {
      code: 'all_hunks_failed',
      traces: [{
        filename: 'src/webhook.py',
        lineRange: '1-209',
        runtime: 'pi',
        status: 'turn_limit',
        numTurns: 50,
        spans: [
          {
            traceId: 't',
            spanId: 'b',
            op: 'gen_ai.execute_tool',
            startTimeUnixMs: 2,
            attributes: { 'gen_ai.tool.name': 'grep', 'gen_ai.tool.call.arguments': '{"pattern":"get_release_hook"}' },
          },
          {
            traceId: 't',
            spanId: 'a',
            op: 'gen_ai.execute_tool',
            startTimeUnixMs: 1,
            attributes: { 'gen_ai.tool.name': 'read', 'gen_ai.tool.call.arguments': '{"path":"src/webhook.py"}' },
          },
          { traceId: 't', spanId: 'c', op: 'gen_ai.chat', startTimeUnixMs: 0 },
        ],
      }],
    });
    vi.mocked(runEvalSkill).mockRejectedValueOnce(error);
    const harness = createWardenEvalHarness({ apiKey: 'key' });

    const thrown = await harness.run(makeMeta(), { metadata: {} } as never).catch((caught: unknown) => caught);

    expect(thrown).toBe(error);
    const [trace] = getHarnessRunFromError(thrown)?.traces ?? [];
    expect(trace).toMatchObject({
      name: 'src/webhook.py:1-209',
      metadata: { status: 'turn_limit', numTurns: 50 },
    });
    expect(trace?.spans.map((span) => [span.kind, span.attributes?.['gen_ai.tool.name']])).toEqual([
      ['tool', 'grep'],
      ['tool', 'read'],
      ['model', undefined],
    ]);
  });
});
