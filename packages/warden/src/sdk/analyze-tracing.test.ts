import { afterAll, expect, it, vi } from 'vitest';
import type { EventContext } from '../types/index.js';
import { Sentry, ensureLocalTracing } from '../sentry.js';
import { startTracedSpan } from '../sentry-trace.js';
import { runSkill } from './reviewer/skill.js';
import { getRuntime, type Runtime } from './runtimes/index.js';

// No Sentry.init here: this file covers trace capture when Warden has to start
// local tracing itself, as eval runs do.
vi.mock('./runtimes/index.js', () => ({
  getRuntime: vi.fn(),
  getRuntimeProviderOptions: vi.fn(() => undefined),
}));

afterAll(async () => {
  await Sentry.close(0);
});

function makeContext(): EventContext {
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
        patch: '@@ -10,1 +10,1 @@\n-old10\n+new10',
        chunks: 1,
      }],
    },
  };
}

it('captures tool spans on every run when no Sentry client was set up', async () => {
  vi.mocked(getRuntime).mockReturnValue({
    name: 'pi',
    runSkill: vi.fn(async () => {
      startTracedSpan(
        { op: 'gen_ai.execute_tool', name: 'execute_tool read', attributes: { 'gen_ai.tool.name': 'read' } },
        () => undefined,
      );
      return {
        result: {
          status: 'success',
          text: '{"findings":[]}',
          usage: { inputTokens: 10, outputTokens: 5, costUSD: 0.001 },
          numTurns: 2,
        },
      };
    }),
    runAuxiliary: vi.fn(),
    runSynthesis: vi.fn(),
  } as unknown as Runtime);
  const skill = { name: 'security-review', description: 'Security review.', prompt: 'Return findings as JSON.' };

  const toolSpanCounts: number[] = [];
  for (let run = 0; run < 2; run++) {
    const report = await runSkill(skill, makeContext(), { runtime: 'pi', captureTraces: true, postProcessFindings: false });
    toolSpanCounts.push(report.traces?.[0]?.spans?.filter((span) => span.op === 'gen_ai.execute_tool').length ?? 0);
  }

  expect(toolSpanCounts).toEqual([1, 1]);
});

it('records the turn count on the hunk span next to its finding count', async () => {
  vi.mocked(getRuntime).mockReturnValue({
    name: 'pi',
    runSkill: vi.fn(async () => ({
      result: {
        status: 'success',
        text: JSON.stringify({
          findings: [{
            id: 'TURN-1',
            severity: 'medium',
            title: 'Broken thing',
            description: 'It breaks.',
            location: { path: 'src/example.ts', startLine: 10 },
          }],
        }),
        usage: { inputTokens: 10, outputTokens: 5, costUSD: 0.001 },
        numTurns: 7,
      },
    })),
    runAuxiliary: vi.fn(),
    runSynthesis: vi.fn(),
  } as unknown as Runtime);
  const skill = { name: 'code-review', description: 'Code review.', prompt: 'Return findings as JSON.' };

  ensureLocalTracing();
  const hunkSpans: Record<string, unknown>[] = [];
  Sentry.getClient()?.on('spanEnd', (span) => {
    const { attributes } = Sentry.spanToJSON(span);
    if (attributes['sentry.op'] === 'skill.analyze_hunk') hunkSpans.push(attributes);
  });

  await runSkill(skill, makeContext(), { runtime: 'pi', postProcessFindings: false });

  expect(hunkSpans).toEqual([
    expect.objectContaining({
      'gen_ai.agent.name': 'code-review',
      'warden.finding.count': 1,
      'warden.sdk.num_turns': 7,
    }),
  ]);
});
