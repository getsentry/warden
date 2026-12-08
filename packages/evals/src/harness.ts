import { z } from 'zod';
import { createJudge } from 'vitest-evals';
import type { JudgeContext } from 'vitest-evals';
import {
  attachHarnessRunToError,
  createFailedHarnessRun,
  normalizeContent,
  normalizeMetadata,
  normalizeSpanAttributes,
  toJsonValue,
  type Harness,
  type JsonValue,
  type NormalizedSpan,
  type NormalizedTrace,
} from 'vitest-evals/harness';
import { randomUUID } from 'node:crypto';
import { isSentryEnabled, Sentry } from '../../warden/src/sentry.js';
import { runJudge, type JudgeOptions } from './judge.js';
import { runEvalSkill, type RunEvalOptions } from './runner.js';
import { evalPassed, type EvalMeta, type JudgeResponse } from './types.js';
import { usageToSummary } from './usage.js';
import { FindingSchema, HunkFailureSchema, SkillRunnerError, type Finding, type HunkTrace, type SkillReport, type TraceSpan, type UsageStats } from '@sentry/warden';

export const WardenEvalOutputSchema = z.object({
  name: z.string(),
  summary: z.string(),
  skill: z.string(),
  runtime: z.string().optional(),
  model: z.string().optional(),
  findings: z.array(FindingSchema),
  /** Agent turns on the hunk that produced each finding, in finding order. Null when no traced hunk covers it. */
  findingTurns: z.array(z.number().int().nonnegative().nullable()).optional(),
  failedHunks: z.number().int().nonnegative().optional(),
  /** Changed files with at least one reviewed hunk, sorted. */
  reviewedFiles: z.array(z.string()).optional(),
  failedExtractions: z.number().int().nonnegative().optional(),
  hunkFailures: z.array(HunkFailureSchema).optional(),
});
export type WardenEvalOutput = z.infer<typeof WardenEvalOutputSchema>;

function usageMetadata(usage: UsageStats | undefined): JsonValue | undefined {
  if (!usage) {
    return undefined;
  }

  return toJsonValue({
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    costUSD: usage.costUSD,
  });
}

function lineRangeContains(lineRange: string, line: number): boolean {
  const [start, end] = lineRange.split('-').map(Number);
  return start !== undefined && line >= start && line <= (end ?? start);
}

/**
 * Match each finding to the traced hunk that covers its file and start line,
 * and return that hunk's agent turns.
 */
function findingTurns(findings: Finding[], traces: HunkTrace[] | undefined): (number | null)[] {
  return findings.map((finding) => {
    const location = finding.location;
    if (!location) return null;
    const turns = (traces ?? []).flatMap((trace) =>
      trace.numTurns !== undefined
        && trace.filename === location.path
        && lineRangeContains(trace.lineRange, location.startLine)
        ? [trace.numTurns]
        : []
    );
    return turns.length > 0 ? Math.max(...turns) : null;
  });
}

function reportToOutput(name: string, report: SkillReport): WardenEvalOutput {
  return {
    name,
    summary: report.summary,
    skill: report.skill,
    runtime: report.runtime,
    model: report.model,
    findings: report.findings,
    findingTurns: findingTurns(report.findings, report.traces),
    failedHunks: report.failedHunks,
    reviewedFiles: [...new Set((report.traces ?? []).map((trace) => trace.filename))].sort(),
    failedExtractions: report.failedExtractions,
    hunkFailures: report.hunkFailures,
  };
}

/** Longest string attribute kept per span, such as a tool result holding a whole file. */
const MAX_SPAN_ATTRIBUTE_CHARS = 2000;

const SPAN_KINDS: Record<string, NonNullable<NormalizedSpan['kind']>> = {
  'gen_ai.invoke_agent': 'agent',
  'gen_ai.chat': 'model',
  'gen_ai.execute_tool': 'tool',
};

function toNormalizedSpan(span: TraceSpan): NormalizedSpan {
  const attributes = Object.fromEntries(
    Object.entries(span.attributes ?? {}).map(([key, value]) => [
      key,
      typeof value === 'string' ? value.slice(0, MAX_SPAN_ATTRIBUTE_CHARS) : value,
    ])
  );
  return {
    id: span.spanId,
    traceId: span.traceId,
    parentId: span.parentSpanId,
    name: span.name ?? span.op ?? 'span',
    kind: SPAN_KINDS[span.op ?? ''] ?? 'custom',
    startedAt: span.startTimeUnixMs !== undefined ? new Date(span.startTimeUnixMs).toISOString() : undefined,
    finishedAt: span.endTimeUnixMs !== undefined ? new Date(span.endTimeUnixMs).toISOString() : undefined,
    durationMs: span.durationMs,
    status: span.status && span.status !== 'ok' ? 'error' : 'ok',
    attributes: normalizeSpanAttributes(attributes),
  };
}

/**
 * One trace per analyzed hunk, with every model turn and tool call, so a
 * report shows what Warden did on each case. Long attributes are truncated
 * to keep reports small.
 */
function toNormalizedTraces(traces: HunkTrace[] | undefined): NormalizedTrace[] | undefined {
  if (!traces || traces.length === 0) return undefined;
  return traces.map((trace) => ({
    id: trace.traceId,
    name: `${trace.filename}:${trace.lineRange}`,
    durationMs: trace.durationMs,
    metadata: normalizeMetadata({
      file: trace.filename,
      lineRange: trace.lineRange,
      status: trace.status,
      numTurns: trace.numTurns,
    }),
    spans: (trace.spans ?? []).map(toNormalizedSpan),
  }));
}

function failedJudgeReasons(
  meta: EvalMeta,
  response: JudgeResponse,
  findings: Finding[]
): string[] {
  const reasons: string[] = [];

  for (let i = 0; i < meta.should_find.length; i++) {
    const assertion = meta.should_find[i];
    if (!assertion?.required) {
      continue;
    }

    const verdict = response.expectations[i];
    if (!verdict) {
      reasons.push(`missing verdict for should_find[${i}]`);
      continue;
    }

    const matchedFinding = verdict.matchedFindingIndex === null
      ? undefined
      : findings[verdict.matchedFindingIndex];
    if (!verdict.met) {
      reasons.push(`should_find[${i}] not met: ${verdict.reasoning}`);
    } else if (assertion.severity) {
      if (!matchedFinding) {
        reasons.push(`should_find[${i}] severity could not be checked: no matched finding`);
      } else if (matchedFinding.severity !== assertion.severity) {
        reasons.push(
          `should_find[${i}] severity mismatch: expected ${assertion.severity}, got ${matchedFinding.severity}`
        );
      }
    }
  }

  for (let i = 0; i < meta.should_not_find.length; i++) {
    const verdict = response.antiExpectations[i];
    if (verdict?.violated) {
      reasons.push(`should_not_find[${i}] violated: ${verdict.reasoning}`);
    }
  }

  return reasons;
}

export function createWardenEvalHarness(options: RunEvalOptions): Harness<EvalMeta, JsonValue> {
  return {
    name: 'warden',
    run: async (meta, context) => {
      const modelOverride = typeof context.metadata['model'] === 'string'
        ? context.metadata['model']
        : undefined;
      const runtimeOverride = context.metadata['runtime'] === 'claude'
        || context.metadata['runtime'] === 'pi'
          ? context.metadata['runtime']
          : undefined;
      // With Sentry on, every model and tool span of the case, across all of its
      // hunks, shares one conversation that Sentry Evals links from the case.
      const conversationId = isSentryEnabled() ? randomUUID() : undefined;
      // Case labels ride along so reporters can slice results by them.
      const caseArtifacts: Record<string, JsonValue> = {
        ...(conversationId ? { conversationId } : {}),
        ...(meta.metadata && Object.keys(meta.metadata).length > 0 ? { metadata: meta.metadata } : {}),
      };
      let result: Awaited<ReturnType<typeof runEvalSkill>>;
      try {
        result = await Sentry.withScope((scope) => {
          if (conversationId) scope.setConversationId(conversationId);
          return Sentry.startSpan(
            { op: 'eval.case', name: meta.name, forceTransaction: true },
            () => runEvalSkill(meta, {
              ...options,
              model: modelOverride ?? options.model,
              runtime: runtimeOverride ?? options.runtime,
            }),
          );
        });
      } catch (error) {
        const traces = error instanceof SkillRunnerError ? toNormalizedTraces(error.traces) : undefined;
        const hasArtifacts = Object.keys(caseArtifacts).length > 0;
        if (!traces && !hasArtifacts) throw error;
        throw attachHarnessRunToError(error, {
          ...createFailedHarnessRun(meta, error, hasArtifacts ? { artifacts: caseArtifacts } : undefined),
          ...(traces ? { traces } : {}),
        });
      }
      const output = reportToOutput(result.name, result.report);
      const traces = toNormalizedTraces(result.report.traces);
      // How much waste a case still spends: files it should skip that got a review.
      const shouldSkip = meta.should_skip ?? [];
      if (shouldSkip.length > 0) {
        caseArtifacts['metadata'] = {
          ...meta.metadata,
          skippable_files: shouldSkip.length,
          skippable_files_reviewed: shouldSkip.filter((path) => output.reviewedFiles?.includes(path)).length,
        };
      }

      return {
        output: toJsonValue(output) as JsonValue,
        session: {
          messages: [
            {
              role: 'user',
              content: normalizeContent({
                name: result.name,
                given: meta.given,
                shouldFind: meta.should_find,
                shouldNotFind: meta.should_not_find,
              }),
            },
            {
              role: 'assistant',
              content: normalizeContent(output),
            },
          ],
          provider: result.report.runtime,
          model: result.report.model,
          metadata: normalizeMetadata({
            category: meta.category,
            scenario: meta.name,
            skill: result.report.skill,
          }),
        },
        usage: usageToSummary({
          provider: result.report.runtime ?? 'unknown',
          model: result.report.model ?? 'unknown',
          usage: result.report.usage,
        }),
        timings: { totalMs: result.durationMs },
        ...(traces ? { traces } : {}),
        artifacts: {
          logs: toJsonValue(result.logs) ?? [],
          ...caseArtifacts,
        },
        errors: result.report.error
          ? [{
              type: result.report.error.code,
              message: result.report.error.message,
            }]
          : [],
      };
    },
  };
}

/** Create the LLM judge that scores Warden findings against eval assertions. */
/**
 * Findings that match no should_find assertion: likely false positives, or
 * real bugs the scenario does not know about. Null when the judge gave no
 * verdict for each finding.
 */
function unmatchedFindings(response: JudgeResponse, findings: Finding[]): Finding[] | null {
  if (response.findings.length !== findings.length) {
    return null;
  }
  return findings.filter((_, i) => response.findings[i]?.matchedExpectationIndex === null);
}

export function createWardenEvalJudge(options: JudgeOptions) {
  return createJudge<JudgeContext<EvalMeta, JsonValue>>('WardenEvalJudge', async ({ input, run }) => {
    const output = WardenEvalOutputSchema.safeParse(run.output);
    if (!output.success) {
      return {
        score: 0,
        metadata: {
          rationale: `Invalid Warden harness output: ${output.error.message}`,
        },
      };
    }

    const meta = input;
    const findings = output.data.findings;
    const judgeResult = await runJudge(meta, findings, options);
    if (judgeResult.error) {
      return {
        score: 0,
        metadata: {
          rationale: `Judge failed: ${judgeResult.error}`,
          output: judgeResult.response,
          usage: usageMetadata(judgeResult.usage),
        },
      };
    }

    const passed = evalPassed(meta, judgeResult.response, findings);
    const reasons = failedJudgeReasons(meta, judgeResult.response, findings);
    const unmatched = unmatchedFindings(judgeResult.response, findings);

    return {
      score: passed ? 1 : 0,
      metadata: {
        rationale: reasons.length > 0 ? reasons.join('; ') : 'All eval assertions passed.',
        unmatchedFindings: unmatched?.length ?? null,
        // Share of findings that match an expected bug. Null with no findings to rate.
        precision: unmatched && findings.length > 0
          ? (findings.length - unmatched.length) / findings.length
          : null,
        unmatchedFindingTitles: unmatched?.map((finding) => finding.title) ?? null,
        // Turns on the hunk behind the finding that met each should_find, in order.
        matchedFindingTurns: judgeResult.response.expectations.map((verdict) =>
          verdict.matchedFindingIndex === null
            ? null
            : output.data.findingTurns?.[verdict.matchedFindingIndex] ?? null
        ),
        output: judgeResult.response,
        usage: usageMetadata(judgeResult.usage),
      },
    };
  });
}
