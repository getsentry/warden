import type { Span } from '@sentry/node';
import type { SkillDefinition } from '../config/schema.js';
import { isExtractionErrorCode } from '../types/index.js';
import type { ErrorCode, Finding, RetryConfig } from '../types/index.js';
import { getHunkLineRange, type HunkWithContext } from '../diff/index.js';
import { Sentry, emitExtractionMetrics, emitRetryMetric, emitSkillMetrics, ensureLocalTracing } from '../sentry.js';
import { SkillRunnerError, WardenAuthenticationError, isBudgetLimitError, isRetryableError, isAuthenticationError, isAuthenticationErrorMessage, isSubprocessError, classifyError, mapExtractionErrorCode, sanitizeErrorMessage, type ProviderErrorContext } from './errors.js';
import { genAiProviderName } from './otel.js';
import type { CircuitBreakerReason } from './circuit-breaker.js';
import { DEFAULT_RETRY_CONFIG, calculateRetryDelay, sleep } from './retry.js';
import { aggregateUsage, emptyUsage, estimateTokens, aggregateAuxiliaryUsage, aggregateAuxiliaryUsageAttribution, resolveResponseModel } from './usage.js';
import { buildHunkSystemPrompt, buildHunkUserPrompt, type PRPromptContext } from './prompt.js';
import { extractFindingsJson, extractFindingsWithLLM, validateFindings } from './extract.js';
import type { ExtractFindingsResult } from './extract.js';
import { postProcessFindings } from './post-process.js';
import { buildFileReports } from './report-files.js';
import { getRuntime, getRuntimeProviderOptions } from './runtimes/index.js';
import type { SkillRunResult } from './runtimes/index.js';
import {
  LARGE_PROMPT_THRESHOLD_CHARS,
  DEFAULT_ANALYSIS_CONCURRENCY,
  type AuxiliaryUsageEntry,
  type HunkAnalysisResult,
  type HunkAnalysisCallbacks,
  type SkillRunnerOptions,
  type PreparedFile,
  type FileAnalysisCallbacks,
  type FileAnalysisResult,
  type ChunkAnalysisResult,
} from './types.js';
import { emptyRunSummary, prepareSkillFiles } from './prepare.js';
import type { EventContext, SkillReport, UsageStats, HunkFailure, HunkTrace, VerifierRejections } from '../types/index.js';
import type { SourceSnippet, SourceSnippetLine } from '../types/index.js';
import { AsyncWorkQueue } from '../utils/index.js';
import { getSpanContext, startTraceRecorder, withTraceRecorder, type TraceRecorder } from '../sentry-trace.js';

/** Result from parsing hunk output */
interface ParseHunkOutputResult {
  findings: Finding[];
  /** Whether extraction failed (both regex and LLM fallback) */
  extractionFailed: boolean;
  /** Which extraction method succeeded */
  extractionMethod: 'regex' | 'llm' | 'none';
  /** Error message if extraction failed */
  extractionError?: string;
  /** Preview of the output that failed to parse */
  extractionPreview?: string;
  /** Usage from LLM extraction fallback, if invoked */
  extractionUsage?: UsageStats;
}

function notifyHunkFailed(
  callbacks: HunkAnalysisCallbacks | undefined,
  lineRange: string,
  message: string,
): void {
  if (callbacks) {
    callbacks.onHunkFailed?.(lineRange, message);
    return;
  }
  console.error(`Hunk analysis failed for ${lineRange}.`);
}

function isAbortRequested(error: unknown, abortController?: AbortController): boolean {
  return (abortController?.signal.aborted ?? false) || classifyError(error).code === 'aborted';
}

function isCircuitBreakerCode(code: ErrorCode | undefined): code is CircuitBreakerReason['code'] {
  return code === 'auth_failed'
    || code === 'provider_unavailable'
    || code === 'budget_exceeded'
    || code === 'invalid_model_selector';
}

function hunkFailureFromCircuit(
  reason: CircuitBreakerReason,
  usage: UsageStats[],
  attempts: number,
  trace?: HunkTrace,
  responseModel?: string,
): HunkAnalysisResult {
  return {
    findings: [],
    usage: aggregateUsage(usage),
    failed: true,
    extractionFailed: false,
    failureCode: reason.code,
    failureMessage: reason.message,
    attempts,
    trace,
    responseModel,
  };
}

function recordCircuitFailure(
  options: SkillRunnerOptions,
  pass: HunkModelPass,
  code: ErrorCode,
  message: string,
  providerContext?: ProviderErrorContext,
): CircuitBreakerReason | undefined {
  if (!isCircuitBreakerCode(code)) return undefined;
  // The fallback model's outcome decides whether this hunk counts as a provider failure.
  if (pass.uncounted && code === 'provider_unavailable') return undefined;
  options.circuitBreaker?.recordFailure(
    code,
    message,
    providerContext,
    providerContext ? options : undefined,
  );
  return options.circuitBreaker?.reason;
}

/** Auth failures on the fallback pass disable the fallback instead of stopping the run. */
function recordAuthFailure(options: SkillRunnerOptions, pass: HunkModelPass, message: string): void {
  if (pass.fallback) return;
  options.circuitBreaker?.recordFailure('auth_failed', message);
}

function providerErrorContext(
  options: SkillRunnerOptions,
  requestedModel: string | undefined,
  result: SkillRunResult,
  message: string,
): ProviderErrorContext {
  const model = result.responseModel ?? requestedModel;
  const runtime = options.runtime ?? 'pi';
  return {
    runtime,
    provider: genAiProviderName(runtime, model, result.responseProvider),
    model,
    status: result.status,
    responseId: result.responseId,
    message: sanitizeErrorMessage(message),
  };
}

function allHunksFailedGuidance(runtime: SkillRunnerOptions['runtime'] | undefined): string {
  if ((runtime ?? 'pi') === 'pi') {
    return 'Verify Pi has credentials for the selected provider/model, or choose a configured Pi model.';
  }

  return "Verify WARDEN_ANTHROPIC_API_KEY is set correctly, or run 'claude login' when using the Claude runtime without an API key.";
}

function buildHunkTrace(args: {
  enabled: boolean | undefined;
  span: Span;
  filename: string;
  lineRange: string;
  runtime: NonNullable<SkillRunnerOptions['runtime']>;
  status: string;
  result?: SkillRunResult;
  traceRecorder?: TraceRecorder;
}): HunkTrace | undefined {
  if (!args.enabled) return undefined;

  const spanContext = getSpanContext(args.span);
  const spans = args.traceRecorder?.snapshot();
  const childTraceId = spans?.find((span) => span.traceId)?.traceId;

  const trace: HunkTrace = {
    filename: args.filename,
    lineRange: args.lineRange,
    runtime: args.runtime,
    status: args.status,
    traceId: spanContext?.traceId ?? childTraceId,
    spanId: spanContext?.spanId,
    responseId: args.result?.responseId,
    responseModel: args.result?.responseModel,
    sessionId: args.result?.sessionId,
    durationMs: args.result?.durationMs,
    durationApiMs: args.result?.durationApiMs,
    numTurns: args.result?.numTurns,
    spans,
  };
  return trace;
}

/**
 * Parse findings from a hunk analysis result.
 * Uses a two-tier extraction strategy:
 * 1. Regex-based extraction (fast, handles well-formed output)
 * 2. LLM fallback using haiku (handles malformed output gracefully)
 */
async function parseHunkOutput(
  result: SkillRunResult,
  filename: string,
  skillName: string,
  options: SkillRunnerOptions
): Promise<ParseHunkOutputResult> {
  if (result.status !== 'success') {
    // SDK error - not an extraction failure, just no findings
    return { findings: [], extractionFailed: false, extractionMethod: 'none' };
  }

  // Tier 1: Try regex-based extraction first (fast)
  const extracted = extractFindingsJson(result.text);

  if (extracted.success) {
    return { findings: validateFindings(extracted.findings, filename), extractionFailed: false, extractionMethod: 'regex' };
  }

  // Tier 2: Try LLM fallback for malformed output, then retry once because
  // structured extraction failures can be transient even when analysis succeeded.
  const extractionUsage: UsageStats[] = [];
  let lastFailure: Extract<ExtractFindingsResult, { success: false }> | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const fallback = await extractFindingsWithLLM(result.text, {
      apiKey: options.apiKey,
      runtime: options.runtime,
      model: options.auxiliaryModel,
      effort: options.auxiliaryEffort,
      maxRetries: options.auxiliaryMaxRetries,
      agentName: skillName,
    });
    if (fallback.usage) extractionUsage.push(fallback.usage);
    if (fallback.success) {
      return {
        findings: validateFindings(fallback.findings, filename),
        extractionFailed: false,
        extractionMethod: 'llm',
        extractionUsage: aggregateUsage(extractionUsage),
      };
    }
    lastFailure = fallback;
  }

  return {
    findings: [],
    extractionFailed: true,
    extractionMethod: 'none',
    extractionError: lastFailure?.error ?? extracted.error,
    extractionPreview: lastFailure?.preview ?? extracted.preview,
    extractionUsage: extractionUsage.length > 0 ? aggregateUsage(extractionUsage) : undefined,
  };
}

/**
 * Filter findings whose startLine falls outside the hunk line range.
 * Findings without a location are kept (general findings).
 */
export function filterOutOfRangeFindings(
  findings: Finding[],
  hunkRange: { start: number; end: number }
): { filtered: Finding[]; dropped: Finding[] } {
  const filtered: Finding[] = [];
  const dropped: Finding[] = [];

  function isWithinHunk(finding: Finding): boolean {
    if (!finding.location) return true;
    const { startLine } = finding.location;
    return startLine >= hunkRange.start && startLine <= hunkRange.end;
  }

  for (const finding of findings) {
    if (isWithinHunk(finding)) {
      filtered.push(finding);
    } else {
      dropped.push(finding);
    }
  }
  return { filtered, dropped };
}

function hunkSourceLines(hunkCtx: HunkWithContext): SourceSnippetLine[] {
  const lines: SourceSnippetLine[] = [];
  for (const [index, content] of hunkCtx.contextBefore.entries()) {
    lines.push({ line: hunkCtx.contextStartLine + index, content });
  }

  let newLine = hunkCtx.hunk.newStart;
  for (const diffLine of hunkCtx.hunk.lines) {
    if (diffLine.startsWith('-')) continue;
    if (!diffLine.startsWith('+') && !diffLine.startsWith(' ')) continue;
    const content = diffLine.slice(1);
    lines.push({ line: newLine, content });
    newLine += 1;
  }

  const afterStart = hunkCtx.hunk.newStart + hunkCtx.hunk.newCount;
  for (const [index, content] of hunkCtx.contextAfter.entries()) {
    lines.push({ line: afterStart + index, content });
  }

  return lines;
}

export function buildSourceSnippet(
  finding: Finding,
  hunkCtx: HunkWithContext,
  contextLines = 3
): SourceSnippet | undefined {
  if (!finding.location) return undefined;

  const targetStartLine = finding.location.startLine;
  const targetEndLine = finding.location.endLine ?? targetStartLine;
  const startLine = Math.max(1, targetStartLine - contextLines);
  const endLine = targetEndLine + contextLines;
  const lines = hunkSourceLines(hunkCtx)
    .filter((line) => line.line >= startLine && line.line <= endLine)
    .map((line) => ({
      ...line,
      highlighted: line.line >= targetStartLine && line.line <= targetEndLine,
    }));

  if (lines.length === 0) return undefined;
  const firstLine = lines[0];
  const lastLine = lines.at(-1);
  if (!firstLine || !lastLine) return undefined;

  return {
    path: finding.location.path,
    language: hunkCtx.language,
    startLine: firstLine.line,
    endLine: lastLine.line,
    targetStartLine,
    targetEndLine,
    lines,
  };
}

function attachSourceSnippets(findings: Finding[], hunkCtx: HunkWithContext): Finding[] {
  return findings.map((finding) => {
    if (!finding.location) return finding;
    const sourceSnippet = buildSourceSnippet(finding, hunkCtx);
    return sourceSnippet ? { ...finding, sourceSnippet } : finding;
  });
}

/** One pass over a hunk with a single model. */
interface HunkModelPass {
  model: string | undefined;
  /** Provider failures on this pass do not count toward the circuit breaker. */
  uncounted?: boolean;
  /** This pass runs on the fallback model. */
  fallback?: boolean;
}

/**
 * Analyze a single hunk, retrying it on the fallback model when the primary
 * model's provider fails or its answer hits the output limit. Once the primary
 * provider fails repeatedly, the run skips it.
 */
async function analyzeHunk(
  skill: SkillDefinition,
  hunkCtx: HunkWithContext,
  repoPath: string,
  options: SkillRunnerOptions,
  callbacks?: HunkAnalysisCallbacks,
  prContext?: PRPromptContext,
  parentSpan?: Span,
): Promise<HunkAnalysisResult> {
  const run = (pass: HunkModelPass) =>
    analyzeHunkWithModel(skill, hunkCtx, repoPath, options, pass, callbacks, prContext, parentSpan);
  const { fallbackModel, circuitBreaker } = options;
  const primaryModel = options.model ?? '';
  if (!fallbackModel || fallbackModel === options.model || circuitBreaker?.fallbackAvailable === false) {
    return run({ model: options.model });
  }

  const skipPrimary = circuitBreaker?.primaryUnavailable(primaryModel) ?? false;
  const primary = skipPrimary ? undefined : await run({ model: options.model, uncounted: true });
  // A runaway answer is not an outage: retry it once as best effort, leaving
  // the failure streak and the circuit breaker alone.
  const outputLimited = primary?.runStatus === 'output_limit';
  if (primary) {
    const providerFailed = primary.failureCode === 'provider_unavailable';
    if (!(providerFailed || outputLimited) || circuitBreaker?.reason) {
      if (!primary.failed) circuitBreaker?.recordPrimarySuccess(primaryModel);
      return primary;
    }
    if (providerFailed) circuitBreaker?.recordPrimaryFailure(primaryModel);
  }

  Sentry.addBreadcrumb({
    category: 'model.fallback',
    message: 'Analyzing hunk on fallback model',
    data: { skill: skill.name, filename: hunkCtx.filename, model: options.model, fallbackModel, reason: primary?.runStatus ?? primary?.failureCode },
    level: 'warning',
  });
  let fallback: HunkAnalysisResult;
  try {
    fallback = await run({ model: fallbackModel, fallback: true, uncounted: outputLimited });
  } catch (error) {
    if (!(error instanceof WardenAuthenticationError)) throw error;
    // A missing or bad fallback key must not make a run worse than no fallback.
    circuitBreaker?.disableFallback();
    console.error(`Fallback model ${fallbackModel} failed authentication; continuing without it.`);
    if (!primary) return run({ model: options.model });
    if (primary.failureCode === 'provider_unavailable') {
      circuitBreaker?.recordFailure('provider_unavailable', primary.failureMessage ?? 'Provider unavailable');
    }
    return primary;
  }
  if (!primary) return { ...fallback, model: fallbackModel };
  // Keep the output-limited primary only when the retry hit an uncounted outage;
  // other fallback failures, such as a budget cap, must surface.
  const kept = outputLimited && fallback.failureCode === 'provider_unavailable'
    ? primary
    : { ...fallback, model: fallbackModel };
  return {
    ...kept,
    usage: aggregateUsage([primary.usage, fallback.usage]),
    attempts: (primary.attempts ?? 0) + (fallback.attempts ?? 0),
  };
}

/**
 * Analyze a single hunk on one model with retry logic for transient failures.
 */
async function analyzeHunkWithModel(
  skill: SkillDefinition,
  hunkCtx: HunkWithContext,
  repoPath: string,
  options: SkillRunnerOptions,
  pass: HunkModelPass,
  callbacks?: HunkAnalysisCallbacks,
  prContext?: PRPromptContext,
  parentSpan?: Span,
): Promise<HunkAnalysisResult> {
  if (options.captureTraces) {
    ensureLocalTracing();
  }

  const lineRange = callbacks?.lineRange ?? formatHunkLineRange(hunkCtx);

  return Sentry.startSpan(
    {
      op: 'skill.analyze_hunk',
      name: `analyze hunk ${hunkCtx.filename}:${lineRange}`,
      ...(parentSpan ? { parentSpan } : {}),
      attributes: {
        'gen_ai.agent.name': skill.name,
        'code.file.path': hunkCtx.filename,
        'warden.hunk.line_range': lineRange,
      },
    },
    async (span) => {
      const { abortController, retry } = options;
      const runtimeName = options.runtime ?? 'pi';
      const traceRecorder = options.captureTraces ? startTraceRecorder(span) : undefined;

      const systemPrompt = buildHunkSystemPrompt(skill, options.historicalEvidence);
      const userPrompt = buildHunkUserPrompt(skill, hunkCtx, prContext);

      // Report prompt size information
      const systemChars = systemPrompt.length;
      const userChars = userPrompt.length;
      const totalChars = systemChars + userChars;
      const estimatedTokensCount = estimateTokens(totalChars);

      // Always call onPromptSize if provided (for debug mode)
      callbacks?.onPromptSize?.(callbacks.lineRange, systemChars, userChars, totalChars, estimatedTokensCount);

      // Warn about large prompts
      if (totalChars > LARGE_PROMPT_THRESHOLD_CHARS) {
        callbacks?.onLargePrompt?.(callbacks.lineRange, totalChars, estimatedTokensCount);
      }

      // Merge retry config with defaults
      const retryConfig: Required<RetryConfig> = {
        ...DEFAULT_RETRY_CONFIG,
        ...retry,
      };

      let lastError: unknown;
      // Track accumulated usage across retry attempts for accurate cost reporting
      const accumulatedUsage: UsageStats[] = [];

      for (let attempt = 0; attempt <= retryConfig.maxRetries; attempt++) {
        const circuitReason = options.circuitBreaker?.reason;
        if (circuitReason) {
          return hunkFailureFromCircuit(
            circuitReason,
            accumulatedUsage,
            attempt,
            buildHunkTrace({
              enabled: options.captureTraces,
              span,
              filename: hunkCtx.filename,
              lineRange,
              runtime: runtimeName,
              status: circuitReason.code,
              traceRecorder,
            }),
          );
        }

        // Check for abort before each attempt
        if (abortController?.signal.aborted) {
          callbacks?.onHunkFailed?.(callbacks.lineRange, 'Analysis aborted');
          return {
            findings: [],
            usage: aggregateUsage(accumulatedUsage),
            failed: true,
            extractionFailed: false,
            failureCode: 'aborted',
            failureMessage: 'Analysis aborted',
            attempts: attempt,
            trace: buildHunkTrace({
              enabled: options.captureTraces,
              span,
              filename: hunkCtx.filename,
              lineRange,
              runtime: runtimeName,
              status: 'aborted',
              traceRecorder,
            }),
          };
        }

        try {
          const runtime = getRuntime(runtimeName);
          const { result: resultMessage, authError } = await withTraceRecorder(traceRecorder, () => runtime.runSkill({
            apiKey: options.apiKey,
            systemPrompt,
            userPrompt,
            repoPath,
            skillName: skill.name,
            skillRoot: skill.rootDir,
            tools: skill.tools,
            parentSpan: span,
            traceRecorder,
            options: {
              maxTurns: options.maxTurns,
              model: pass.model,
              effort: options.effort,
              abortController: options.abortController,
            },
            providerOptions: getRuntimeProviderOptions(runtimeName, {
              pathToClaudeCodeExecutable: options.pathToClaudeCodeExecutable,
            }),
          }));

          // Check for authentication errors from auth_status messages
          // auth_status errors are always auth-related - throw immediately
          if (authError) {
            throw new WardenAuthenticationError(authError, { runtime: runtimeName });
          }

          if (!resultMessage) {
            notifyHunkFailed(callbacks, callbacks?.lineRange ?? lineRange, 'SDK returned no result');
            return {
              findings: [],
              usage: aggregateUsage(accumulatedUsage),
              failed: true,
              extractionFailed: false,
              failureCode: 'sdk_error',
              failureMessage: 'SDK returned no result',
              attempts: attempt + 1,
              trace: buildHunkTrace({
                enabled: options.captureTraces,
                span,
                filename: hunkCtx.filename,
                lineRange,
                runtime: runtimeName,
                status: 'missing_result',
                traceRecorder,
              }),
            };
          }

          // Extract usage from the result, regardless of success/error status
          const usage = resultMessage.usage;
          accumulatedUsage.push(usage);

          // Check if the SDK returned an error result (e.g., max turns, budget exceeded)
          const isError = resultMessage.status !== 'success';

          if (isError) {
            // Extract error messages from SDK result
            const errorMessages = resultMessage.errors;

            // Check if any error indicates authentication failure
            for (const err of errorMessages) {
              if (isAuthenticationErrorMessage(err)) {
                throw new WardenAuthenticationError(undefined, { runtime: runtimeName });
              }
            }

            // SDK error - log and return failure with error details
            const errorSummary = errorMessages.length > 0
              ? sanitizeErrorMessage(errorMessages.join('; '))
              : `Runtime error: ${resultMessage.status}`;
            const failureCode =
              resultMessage.status === 'turn_limit'
                ? 'max_turns'
                : resultMessage.status === 'provider_error'
                  ? (isBudgetLimitError(errorSummary) ? 'budget_exceeded' : 'provider_unavailable')
                  : 'sdk_error';
            const failureMessage = `Runtime execution failed: ${errorSummary}`;
            const openReason = recordCircuitFailure(
              options,
              pass,
              failureCode,
              failureMessage,
              failureCode === 'provider_unavailable'
                ? providerErrorContext(options, pass.model, resultMessage, errorSummary)
                : undefined,
            );
            notifyHunkFailed(callbacks, callbacks?.lineRange ?? lineRange, failureMessage);
            if (openReason) {
              return hunkFailureFromCircuit(
                openReason,
                accumulatedUsage,
                attempt + 1,
                buildHunkTrace({
                  enabled: options.captureTraces,
                  span,
                  filename: hunkCtx.filename,
                  lineRange,
                  runtime: runtimeName,
                  status: resultMessage.status,
                  result: resultMessage,
                  traceRecorder,
                }),
                resultMessage.responseModel,
              );
            }
            return {
              findings: [],
              usage: aggregateUsage(accumulatedUsage),
              failed: true,
              extractionFailed: false,
              failureCode,
              failureMessage,
              attempts: attempt + 1,
              runStatus: resultMessage.status,
              responseModel: resultMessage.responseModel,
              trace: buildHunkTrace({
                enabled: options.captureTraces,
                span,
                filename: hunkCtx.filename,
                lineRange,
                runtime: runtimeName,
                status: resultMessage.status,
                result: resultMessage,
                traceRecorder,
              }),
            };
          }

          options.circuitBreaker?.recordSuccess();
          const parseResult = await withTraceRecorder(
            traceRecorder,
            () => parseHunkOutput(resultMessage, hunkCtx.filename, skill.name, options),
          );

          // Filter findings outside hunk line range (defense-in-depth)
          const hunkRange = getHunkLineRange(hunkCtx.hunk);
          const { filtered, dropped } = filterOutOfRangeFindings(parseResult.findings, hunkRange);
          const filteredFindings = attachSourceSnippets(filtered, hunkCtx);
          if (dropped.length > 0) {
            Sentry.addBreadcrumb({
              category: 'finding.out_of_range',
              message: `Dropped ${dropped.length} finding(s) outside hunk range ${hunkRange.start}-${hunkRange.end}`,
              level: 'warning',
              data: {
                skill: skill.name,
                filename: hunkCtx.filename,
                hunkRange,
                droppedLines: dropped.map((f) => f.location?.startLine),
              },
            });
          }

          // Emit extraction metrics
          emitExtractionMetrics(skill.name, parseResult.extractionMethod, filteredFindings.length);

          // Notify about extraction result (debug mode)
          callbacks?.onExtractionResult?.(
            callbacks.lineRange,
            filteredFindings.length,
            parseResult.extractionMethod
          );

          // Notify about extraction failure if callback provided
          if (parseResult.extractionFailed) {
            callbacks?.onExtractionFailure?.(
              callbacks.lineRange,
              parseResult.extractionError ?? 'unknown_error',
              parseResult.extractionPreview ?? ''
            );
          }

          span.setAttribute('warden.hunk.failed', false);
          span.setAttribute('warden.finding.count', filteredFindings.length);

          return {
            findings: filteredFindings,
            usage: aggregateUsage(accumulatedUsage),
            failed: false,
            extractionFailed: parseResult.extractionFailed,
            extractionError: parseResult.extractionError,
            extractionPreview: parseResult.extractionPreview,
            auxiliaryUsage: parseResult.extractionUsage
              ? [{
                  agent: 'extraction',
                  usage: parseResult.extractionUsage,
                  model: options.auxiliaryModel,
                  runtime: runtimeName,
                }]
              : undefined,
            responseModel: resultMessage.responseModel,
            trace: buildHunkTrace({
              enabled: options.captureTraces,
              span,
              filename: hunkCtx.filename,
              lineRange,
              runtime: runtimeName,
              status: resultMessage.status,
              result: resultMessage,
              traceRecorder,
            }),
          };
        } catch (error) {
          lastError = error;

          if (isAbortRequested(error, abortController)) {
            callbacks?.onHunkFailed?.(callbacks.lineRange, 'Analysis aborted');
            return {
              findings: [],
              usage: aggregateUsage(accumulatedUsage),
              failed: true,
              extractionFailed: false,
              failureCode: 'aborted',
              failureMessage: 'Analysis aborted',
              attempts: attempt + 1,
              trace: buildHunkTrace({
                enabled: options.captureTraces,
                span,
                filename: hunkCtx.filename,
                lineRange,
                runtime: runtimeName,
                status: 'aborted',
                traceRecorder,
              }),
            };
          }

          // Re-throw authentication errors (they shouldn't be retried)
          if (error instanceof WardenAuthenticationError) {
            const message = sanitizeErrorMessage(error.message);
            recordAuthFailure(options, pass, message);
            throw error;
          }

          // Subprocess IPC failures (EPIPE, ECONNRESET, etc.) indicate the Claude CLI
          // can't communicate — surface as an auth error with actionable guidance
          if (isSubprocessError(error)) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            recordAuthFailure(options, pass, sanitizeErrorMessage(errorMessage));
            throw new WardenAuthenticationError(
              `Claude Code subprocess failed (${errorMessage}).\n` +
              `This usually means the claude CLI cannot run in this environment.`,
              { cause: error }
            );
          }

          // Authentication errors should surface immediately with helpful guidance
          if (isAuthenticationError(error)) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            recordAuthFailure(options, pass, sanitizeErrorMessage(errorMessage));
            throw new WardenAuthenticationError(undefined, { runtime: options.runtime ?? 'pi', cause: error });
          }

          // Don't retry if not a retryable error or we've exhausted retries
          const shouldRetry = isRetryableError(error) && attempt < retryConfig.maxRetries;
          if (!shouldRetry) {
            break;
          }

          // Calculate delay and wait before retry
          const delayMs = calculateRetryDelay(attempt, retryConfig);
          const errorMessage = sanitizeErrorMessage(error instanceof Error ? error.message : String(error));

          Sentry.addBreadcrumb({
            category: 'retry',
            message: `Retrying hunk analysis`,
            data: { attempt: attempt + 1, error: errorMessage, delayMs },
            level: 'warning',
          });
          emitRetryMetric(skill.name, attempt + 1);

          // Notify about retry in verbose mode
          callbacks?.onRetry?.(
            callbacks.lineRange,
            attempt + 1,
            retryConfig.maxRetries,
            errorMessage,
            delayMs
          );

          try {
            await sleep(delayMs, abortController?.signal);
          } catch {
            // Aborted during sleep
            callbacks?.onHunkFailed?.(callbacks.lineRange, 'Analysis aborted during retry delay');
            return {
              findings: [],
              usage: aggregateUsage(accumulatedUsage),
              failed: true,
              extractionFailed: false,
              failureCode: 'aborted',
              failureMessage: 'Analysis aborted during retry delay',
              attempts: attempt + 1,
              trace: buildHunkTrace({
                enabled: options.captureTraces,
                span,
                filename: hunkCtx.filename,
                lineRange,
                runtime: runtimeName,
                status: 'aborted',
                traceRecorder,
              }),
            };
          }
        }
      }

      // All attempts failed - return failure with any accumulated usage
      const finalError = sanitizeErrorMessage(lastError instanceof Error ? lastError.message : String(lastError));

      // Log the final error
      if (lastError) {
        notifyHunkFailed(callbacks, callbacks?.lineRange ?? lineRange, `All retry attempts failed: ${finalError}`);
      }

      // Also notify via callback if verbose
      if (options.verbose) {
        callbacks?.onRetry?.(
          callbacks.lineRange,
          retryConfig.maxRetries + 1,
          retryConfig.maxRetries,
          `Final failure: ${finalError}`,
          0
        );
      }

      span.setAttribute('warden.hunk.failed', true);
      span.setAttribute('warden.finding.count', 0);

      const { code: retryCode, message } = classifyError(lastError);
      const retryMsg = sanitizeErrorMessage(message);
      const openReason = recordCircuitFailure(
        options,
        pass,
        retryCode,
        retryMsg,
        retryCode === 'provider_unavailable'
          ? {
              runtime: runtimeName,
              provider: genAiProviderName(runtimeName, pass.model),
              model: pass.model,
              status: 'provider_error',
              attempts: retryConfig.maxRetries + 1,
              message: retryMsg,
            }
          : undefined,
      );
      if (openReason) {
        return hunkFailureFromCircuit(
          openReason,
          accumulatedUsage,
          retryConfig.maxRetries + 1,
          buildHunkTrace({
            enabled: options.captureTraces,
            span,
            filename: hunkCtx.filename,
            lineRange,
            runtime: runtimeName,
            status: retryCode,
            traceRecorder,
          }),
        );
      }
      return {
        findings: [],
        usage: aggregateUsage(accumulatedUsage),
        failed: true,
        extractionFailed: false,
        failureCode: retryCode,
        failureMessage: `All retry attempts failed: ${retryMsg}`,
        attempts: retryConfig.maxRetries + 1,
        trace: buildHunkTrace({
          enabled: options.captureTraces,
          span,
          filename: hunkCtx.filename,
          lineRange,
          runtime: runtimeName,
          status: retryCode,
          traceRecorder,
        }),
      };
    },
  );
}

/**
 * Format a hunk's line range as a display string (e.g. "10-20" or "10").
 */
function formatHunkLineRange(hunk: HunkWithContext): string {
  const start = hunk.hunk.newStart;
  const end = start + hunk.hunk.newCount - 1;
  return start === end ? `${start}` : `${start}-${end}`;
}

/**
 * Attach elapsed time to findings if skill start time is available.
 */
function attachElapsedTime(findings: Finding[], skillStartTime: number | undefined): void {
  if (skillStartTime === undefined) return;
  const elapsedMs = Date.now() - skillStartTime;
  for (const finding of findings) {
    finding.elapsedMs = elapsedMs;
  }
}

/**
 * Analyze a single prepared file's hunks.
 */
export async function analyzeFile(
  skill: SkillDefinition,
  file: PreparedFile,
  repoPath: string,
  options: SkillRunnerOptions = {},
  callbacks?: FileAnalysisCallbacks,
  prContext?: PRPromptContext,
  analysisQueue?: AsyncWorkQueue,
): Promise<FileAnalysisResult> {
  return Sentry.startSpan(
    {
      op: 'skill.analyze_file',
      name: `analyze file ${file.filename}`,
      attributes: {
        'gen_ai.agent.name': skill.name,
        'code.file.path': file.filename,
        'warden.hunk.count': file.hunks.length,
      },
    },
    async (span) => {
      const abortController = options.abortController ?? new AbortController();
      const hunkOptions: SkillRunnerOptions = options.abortController
        ? options
        : { ...options, abortController };
      const fileFindings: Finding[] = [];
      const fileUsage: UsageStats[] = [];
      const fileAuxiliaryUsage: AuxiliaryUsageEntry[] = [];
      const hunkFailures: HunkFailure[] = [];
      const hunkTraces: HunkTrace[] = [];
      const fileResponseModels: string[] = [];
      let failedHunks = 0;
      let failedExtractions = 0;

      const concurrency = options.parallel === false
        ? 1
        : options.concurrency ?? DEFAULT_ANALYSIS_CONCURRENCY;
      const queue = analysisQueue ?? new AsyncWorkQueue(concurrency);
      const batchDelayMs = options.parallel === false ? 0 : options.batchDelayMs;
      const completedHunks = await Promise.all(file.hunks.map((hunk, hunkIndex) =>
        queue.run(async () => {
          if (abortController?.signal.aborted) return undefined;

          const lineRange = formatHunkLineRange(hunk);
          callbacks?.onHunkStart?.(hunkIndex + 1, file.hunks.length, lineRange);

          const hunkCallbacks: HunkAnalysisCallbacks | undefined = callbacks
            ? {
                lineRange,
                onLargePrompt: callbacks.onLargePrompt,
                onPromptSize: callbacks.onPromptSize,
                onRetry: callbacks.onRetry,
                onExtractionFailure: callbacks.onExtractionFailure,
                onExtractionResult: callbacks.onExtractionResult,
                onHunkFailed: callbacks.onHunkFailed,
              }
            : undefined;

          const hunkStartTime = Date.now();
          const result = await analyzeHunk(
            skill,
            hunk,
            repoPath,
            hunkOptions,
            hunkCallbacks,
            prContext,
            span,
          ).catch((error: unknown) => {
            abortController.abort();
            throw error;
          });
          const hunkDurationMs = Date.now() - hunkStartTime;

          attachElapsedTime(result.findings, callbacks?.skillStartTime);
          callbacks?.onHunkComplete?.(hunkIndex + 1, result.findings, result.usage);
          const chunkResult: ChunkAnalysisResult = {
            filename: file.filename,
            model: result.model ?? options.model,
            index: hunkIndex + 1,
            total: file.hunks.length,
            lineRange,
            findings: result.findings,
            usage: result.usage,
            durationMs: hunkDurationMs,
            failed: result.failed && result.failureCode !== 'aborted',
            extractionFailed: result.extractionFailed,
            failureCode: result.failureCode,
            failureMessage: result.failureMessage,
            extractionError: result.extractionError,
            extractionPreview: result.extractionPreview,
            auxiliaryUsage: result.auxiliaryUsage,
            trace: result.trace,
          };
          callbacks?.onChunkComplete?.(chunkResult);

          return { lineRange, result };
        }, { delayMs: batchDelayMs, signal: abortController?.signal }),
      ));

      // Promise.all preserves hunk order even when analyses finish out of order.
      for (const completed of completedHunks) {
        if (!completed) continue;
        const { lineRange, result } = completed;

        // `failed` and `extractionFailed` are conceptually mutually exclusive:
        // if analysis failed (no output produced), there's nothing to extract.
        // Use else-if so a future change that violates this invariant doesn't
        // silently double-count (one hunk → two hunkFailures entries +
        // failedHunks AND failedExtractions both incremented).
        if (result.failed && result.failureCode !== 'aborted') {
          failedHunks++;
          hunkFailures.push({
            type: 'analysis',
            filename: file.filename,
            lineRange,
            code: result.failureCode ?? 'unknown',
            message: result.failureMessage ?? 'unknown error',
            ...(result.attempts !== undefined ? { attempts: result.attempts } : {}),
          });
        } else if (result.extractionFailed) {
          failedExtractions++;
          hunkFailures.push({
            type: 'extraction',
            filename: file.filename,
            lineRange,
            code: mapExtractionErrorCode(result.extractionError),
            message: result.extractionError ?? 'unknown extraction error',
            ...(result.extractionPreview !== undefined ? { preview: result.extractionPreview } : {}),
          });
        }

        if (result.trace) {
          hunkTraces.push(result.trace);
        }
        if (result.responseModel) {
          fileResponseModels.push(result.responseModel);
        }

        fileFindings.push(...result.findings);
        fileUsage.push(result.usage);
        if (result.auxiliaryUsage) {
          fileAuxiliaryUsage.push(...result.auxiliaryUsage);
        }
      }

      span.setAttribute('warden.finding.count', fileFindings.length);
      span.setAttribute('warden.hunk.failed_count', failedHunks);
      span.setAttribute('warden.extraction.failed_count', failedExtractions);

      return {
        filename: file.filename,
        findings: fileFindings,
        usage: aggregateUsage(fileUsage),
        failedHunks,
        failedExtractions,
        hunkFailures,
        auxiliaryUsage: fileAuxiliaryUsage.length > 0 ? fileAuxiliaryUsage : undefined,
        traces: hunkTraces.length > 0 ? hunkTraces : undefined,
        responseModels: fileResponseModels.length > 0 ? fileResponseModels : undefined,
      };
    },
  );
}

/**
 * Generate a summary of findings.
 */
export function generateSummary(skillName: string, findings: Finding[]): string {
  if (findings.length === 0) {
    return `${skillName}: No issues found`;
  }

  const counts: Record<string, number> = {};
  for (const f of findings) {
    counts[f.severity] = (counts[f.severity] ?? 0) + 1;
  }

  const parts: string[] = [];
  if (counts['high']) parts.push(`${counts['high']} high`);
  if (counts['medium']) parts.push(`${counts['medium']} medium`);
  if (counts['low']) parts.push(`${counts['low']} low`);

  return `${skillName}: Found ${findings.length} issue${findings.length === 1 ? '' : 's'} (${parts.join(', ')})`;
}

/**
 * Run a skill on a PR, analyzing each hunk separately.
 */
export async function runSkill(
  skill: SkillDefinition,
  context: EventContext,
  options: SkillRunnerOptions = {}
): Promise<SkillReport> {
  // This clone's identity scopes circuit-breaker provider diagnostics to this skill run.
  const scopedOptions: SkillRunnerOptions = {
    ...options,
    abortController: options.abortController ?? new AbortController(),
  };
  return Sentry.startSpan(
    {
      op: 'skill.run',
      name: `run ${skill.name}`,
      attributes: {
        'gen_ai.agent.name': skill.name,
        ...(options.triggerName ? { 'warden.trigger.name': options.triggerName } : {}),
        'warden.file.count': context.pullRequest?.files.length ?? 0,
      },
    },
    async (span) => {
      try {
        const report = await runSkillAnalysis(skill, context, scopedOptions);
        span.setAttribute('warden.finding.count', report.findings.length);
        emitSkillMetrics(report);
        return report;
      } catch (error) {
        span.setAttribute('warden.finding.count', 0);
        throw error;
      }
    },
  );
}

async function runSkillAnalysis(
  skill: SkillDefinition,
  context: EventContext,
  options: SkillRunnerOptions = {}
): Promise<SkillReport> {
  const { parallel = true, callbacks, abortController } = options;
  const startTime = Date.now();

  if (!context.pullRequest) {
    throw new SkillRunnerError('Pull request context required for skill execution');
  }

  const { files: fileHunks, skippedFiles, hunkGate } = prepareSkillFiles(skill, context, {
    contextLines: options.contextLines,
    ignore: options.ignore,
    scan: options.scan,
    chunking: options.chunking,
    skipHunks: options.skipHunks,
  });

  if (fileHunks.length === 0) {
    const report: SkillReport = {
      skill: skill.name,
      summary: emptyRunSummary(hunkGate),
      findings: [],
      usage: emptyUsage(),
      durationMs: Date.now() - startTime,
      model: options.model,
      runtime: options.runtime ?? 'pi',
    };
    if (skippedFiles.length > 0) {
      report.skippedFiles = skippedFiles;
    }
    if (hunkGate) {
      report.hunkGate = hunkGate;
    }
    return report;
  }

  const totalFiles = fileHunks.length;
  const totalHunks = fileHunks.reduce((sum, file) => sum + file.hunks.length, 0);
  const allFindings: Finding[] = [];

  // Track all usage stats for aggregation
  const allUsage: UsageStats[] = [];
  const allAuxiliaryUsage: AuxiliaryUsageEntry[] = [];
  const allTraces: HunkTrace[] = [];
  const allResponseModels: string[] = [];

  // Track failed hunks across all files
  let totalFailedHunks = 0;
  let totalFailedExtractions = 0;

  // Build PR context for inclusion in prompts (helps LLM understand the full scope of changes)
  // For non-PR contexts (CLI file/diff mode), skip the "Other Files" list to avoid
  // bloating every hunk prompt with thousands of filenames.
  const isPullRequest = context.pullRequest.number !== 0;
  const prContext: PRPromptContext = {
    repository: context.repository.fullName,
    changedFiles: isPullRequest ? context.pullRequest.files.map((f) => f.filename) : [],
    title: context.pullRequest.title,
    body: context.pullRequest.body,
    maxContextFiles: options.maxContextFiles,
  };

  /** Wrap analyzeFile with progress callbacks. */
  async function processFile(
    fileHunkEntry: PreparedFile,
    fileIndex: number
  ): Promise<{ filename: string; result: FileAnalysisResult; durationMs: number }> {
    const { filename } = fileHunkEntry;
    let fileStartTime: number | undefined;

    const fileCallbacks: FileAnalysisCallbacks = {
      skillStartTime: callbacks?.skillStartTime,
      onHunkStart: (hunkNum, totalHunks, lineRange) => {
        if (fileStartTime === undefined) {
          fileStartTime = Date.now();
          callbacks?.onFileStart?.(filename, fileIndex, totalFiles);
        }
        callbacks?.onHunkStart?.(filename, hunkNum, totalHunks, lineRange);
      },
      onHunkComplete: (hunkNum, findings, usage) => {
        callbacks?.onHunkComplete?.(filename, hunkNum, findings, usage);
      },
      onLargePrompt: callbacks?.onLargePrompt
        ? (lineRange, chars, estTokens) => {
            callbacks.onLargePrompt?.(filename, lineRange, chars, estTokens);
          }
        : undefined,
      onPromptSize: callbacks?.onPromptSize
        ? (lineRange, systemChars, userChars, totalCharsVal, estTokens) => {
            callbacks.onPromptSize?.(filename, lineRange, systemChars, userChars, totalCharsVal, estTokens);
          }
        : undefined,
      onRetry: callbacks?.onRetry
        ? (lineRange, attemptNum, maxRetries, error, delayMs) => {
            callbacks.onRetry?.(filename, lineRange, attemptNum, maxRetries, error, delayMs);
          }
        : undefined,
      onExtractionFailure: callbacks?.onExtractionFailure
        ? (lineRange, error, preview) => {
            callbacks.onExtractionFailure?.(filename, lineRange, error, preview);
          }
        : undefined,
      onExtractionResult: callbacks?.onExtractionResult
        ? (lineRange, findingsCount, method) => {
            callbacks.onExtractionResult?.(filename, lineRange, findingsCount, method);
          }
        : undefined,
      onHunkFailed: callbacks?.onHunkFailed
        ? (lineRange, error) => {
            callbacks.onHunkFailed?.(filename, lineRange, error);
          }
        : undefined,
    };

    const result = await analyzeFile(
      skill,
      fileHunkEntry,
      context.repoPath,
      options,
      fileCallbacks,
      prContext,
      analysisQueue,
    );

    if (fileStartTime !== undefined) {
      callbacks?.onFileComplete?.(filename, fileIndex, totalFiles);
    }

    return {
      filename,
      result,
      durationMs: fileStartTime === undefined ? 0 : Date.now() - fileStartTime,
    };
  }

  const concurrency = parallel
    ? options.concurrency ?? DEFAULT_ANALYSIS_CONCURRENCY
    : 1;
  const analysisQueue = new AsyncWorkQueue(concurrency);

  // Collect results in input order (Promise.all preserves order)
  const fileResults: { filename: string; result: FileAnalysisResult; durationMs: number }[] = [];

  // Process files - parallel or sequential based on options
  if (parallel) {
    fileResults.push(...await Promise.all(
      fileHunks.map((fileHunkEntry, index) => processFile(fileHunkEntry, index)),
    ));
  } else {
    // Process files sequentially
    for (const [fileIndex, fileHunkEntry] of fileHunks.entries()) {
      // Check for abort before starting new file
      if (abortController?.signal.aborted) break;

      fileResults.push(await processFile(fileHunkEntry, fileIndex));
    }
  }

  // Accumulate results from ordered fileResults
  const allHunkFailures: HunkFailure[] = [];
  for (const fr of fileResults) {
    allFindings.push(...fr.result.findings);
    allUsage.push(fr.result.usage);
    totalFailedHunks += fr.result.failedHunks;
    totalFailedExtractions += fr.result.failedExtractions;
    if (fr.result.hunkFailures.length > 0) {
      allHunkFailures.push(...fr.result.hunkFailures);
    }
    if (fr.result.auxiliaryUsage) {
      allAuxiliaryUsage.push(...fr.result.auxiliaryUsage);
    }
    if (fr.result.traces) {
      allTraces.push(...fr.result.traces);
    }
    if (fr.result.responseModels) {
      allResponseModels.push(...fr.result.responseModels);
    }
  }

  // All hunks failed — typically a systemic problem (auth, subprocess, etc).
  // Throw so direct SDK consumers (evals, scheduled workflows) keep their
  // prior exception-based contract. The CLI path (tasks.ts) has its own
  // all-hunks-fail detection that emits a structured JSONL record instead.
  // Count both analysis and extraction failures: each hunk contributes to
  // at most one (analyzeFile makes them mutually exclusive), and an
  // extraction-only failure scenario would otherwise slip through silently.
  const totalAttemptFailures = totalFailedHunks + totalFailedExtractions;
  const circuitReason = options.circuitBreaker?.reason;
  if (circuitReason && totalAttemptFailures > 0 && allFindings.length === 0) {
    throw new SkillRunnerError(circuitReason.message, {
      code: circuitReason.code,
      providerContext: options.circuitBreaker?.providerContextFor(options),
    });
  }
  if (totalAttemptFailures > 0 && totalAttemptFailures === totalHunks && allFindings.length === 0) {
    const extractionFailures = allHunkFailures.filter((failure) => failure.type === 'extraction');
    if (
      extractionFailures.length === allHunkFailures.length
      && extractionFailures.every((failure) => isExtractionErrorCode(failure.code))
    ) {
      const extractionCodes = [...new Set(extractionFailures.map((failure) => failure.code))];
      const primaryCode = extractionCodes[0];
      if (primaryCode) {
        throw new SkillRunnerError(
          `Findings extraction failed for all ${totalHunks} chunk${totalHunks === 1 ? '' : 's'} (${extractionCodes.join(', ')}).`,
          { code: primaryCode, hunkFailures: allHunkFailures },
        );
      }
    }

    const analysisFailures = allHunkFailures.filter((failure) => failure.type === 'analysis');
    if (
      analysisFailures.length > 0
      && analysisFailures.every((failure) => failure.code === 'invalid_model_selector')
    ) {
      throw new SkillRunnerError(
        analysisFailures[0]?.message ?? 'Invalid Pi model selector.',
        { code: 'invalid_model_selector' },
      );
    }
    if (
      analysisFailures.length > 0
      && analysisFailures.every((failure) => failure.code === 'provider_unavailable')
    ) {
      throw new SkillRunnerError(
        `Provider unavailable: all ${totalHunks} chunk${totalHunks === 1 ? '' : 's'} failed to analyze. Warden stopped early.`,
        { code: 'provider_unavailable' },
      );
    }
    throw new SkillRunnerError(
      `All ${totalHunks} chunk${totalHunks === 1 ? '' : 's'} failed to analyze. ` +
      `This usually indicates an authentication problem. ${allHunksFailedGuidance(options.runtime)}`,
      { code: 'all_hunks_failed' },
    );
  }

  let finalFindings = allFindings;
  let verifierRejections: VerifierRejections | undefined;
  if (options.postProcessFindings !== false) {
    const processed = await postProcessFindings(allFindings, {
      skill,
      repoPath: context.repoPath,
      apiKey: options.apiKey,
      runtime: options.runtime,
      auxiliaryModel: options.auxiliaryModel,
      auxiliaryEffort: options.auxiliaryEffort,
      synthesisModel: options.synthesisModel,
      auxiliaryMaxRetries: options.auxiliaryMaxRetries,
      verifyFindings: options.verifyFindings,
      maxTurns: options.maxTurns,
      abortController: options.abortController,
      pathToClaudeCodeExecutable: options.pathToClaudeCodeExecutable,
      prContext,
      onFindingProcessing: options.callbacks?.onFindingProcessing,
    });
    finalFindings = processed.findings;
    allAuxiliaryUsage.push(...processed.auxiliaryUsage);
    verifierRejections = processed.verifierRejections;
  }

  // Generate summary
  const summary = generateSummary(skill.name, finalFindings);

  // Aggregate usage across all hunks
  const totalUsage = aggregateUsage(allUsage);

  const report: SkillReport = {
    skill: skill.name,
    summary,
    findings: finalFindings,
    usage: totalUsage,
    durationMs: Date.now() - startTime,
    model: resolveResponseModel(allResponseModels, options.model),
    files: buildFileReports(
      fileResults.map((fr) => ({
        filename: fr.filename,
        durationMs: fr.durationMs,
        usage: fr.result.usage,
      })),
      finalFindings,
    ),
  };
  report.runtime = options.runtime ?? 'pi';
  if (skippedFiles.length > 0) {
    report.skippedFiles = skippedFiles;
  }
  if (hunkGate) {
    report.hunkGate = hunkGate;
  }
  if (totalFailedHunks > 0) {
    report.failedHunks = totalFailedHunks;
  }
  if (totalFailedExtractions > 0) {
    report.failedExtractions = totalFailedExtractions;
  }
  if (allHunkFailures.length > 0) {
    report.hunkFailures = allHunkFailures;
  }
  if (options.captureTraces && allTraces.length > 0) {
    report.traces = allTraces;
  }
  const auxUsage = aggregateAuxiliaryUsage(allAuxiliaryUsage);
  if (auxUsage) {
    report.auxiliaryUsage = auxUsage;
  }
  const auxAttribution = aggregateAuxiliaryUsageAttribution(allAuxiliaryUsage);
  if (auxAttribution) {
    report.auxiliaryUsageAttribution = auxAttribution;
  }
  if (verifierRejections) {
    report.verifierRejections = verifierRejections;
  }
  return report;
}
