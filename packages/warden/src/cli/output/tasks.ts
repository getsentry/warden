/**
 * Task execution for skills.
 * Callback-based state updates for CLI and Ink rendering.
 *
 * Reporter spec: specs/reporters.md
 */

import { isExtractionErrorCode } from '../../types/index.js';
import type { SkillReport, SeverityThreshold, ConfidenceThreshold, Finding, UsageStats, EventContext, HunkFailure, AuxiliaryUsageMap, ErrorCode } from '../../types/index.js';
import type { SkillDefinition } from '../../config/schema.js';
import { Sentry, logger } from '../../sentry.js';
import { SkillRunnerError, WardenAuthenticationError, classifyError, type ProviderErrorContext } from '../../sdk/errors.js';
import {
  aggregateUsage,
  reviewSkill,
  type SkillRunnerCallbacks,
  type SkillRunnerOptions,
  type ChunkAnalysisResult,
  type FindingProcessingEvent,
} from '../../sdk/runner.js';
import { ProviderFailureCircuitBreaker } from '../../sdk/circuit-breaker.js';
import { DEFAULT_ANALYSIS_CONCURRENCY } from '../../sdk/types.js';
import { runReviewer, type ReviewerRunOptions } from '../../sdk/reviewer/run.js';
import type { LoadedPlugin } from '../../plugins/loader.js';
import chalk from 'chalk';
import figures from 'figures';
import { Verbosity } from './verbosity.js';
import type { OutputMode } from './tty.js';
import { ICON_CHECK, ICON_SKIPPED } from './icons.js';
import { timestamp } from './tty.js';
import { formatDuration, formatCost, formatLocation, formatSeverityPlain, formatFindingCountsPlain, countBySeverity, pluralize } from './formatters.js';
import { AsyncWorkQueue, runPool } from '../../utils/index.js';

/**
 * Describe an internal extraction error string for people reading CLI output.
 * The raw string still goes to structured output; only this rendering changes.
 */
export function describeExtractionError(raw: string): string {
  if (raw === 'no_api_key_for_fallback') {
    return 'no API key for the fallback extractor, so findings in this chunk were dropped (set WARDEN_ANTHROPIC_API_KEY or ANTHROPIC_API_KEY to recover findings from malformed model output)';
  }
  return raw;
}

function allAnalysisFailuresHaveCode(
  hunkFailures: HunkFailure[],
  code: ErrorCode,
): boolean {
  const analysisFailures = hunkFailures.filter((failure) => failure.type === 'analysis');
  return (
    analysisFailures.length > 0
    && analysisFailures.every((failure) => failure.code === code)
  );
}

function firstAnalysisFailureMessage(hunkFailures: HunkFailure[], code: ErrorCode): string | undefined {
  return hunkFailures.find((failure) => failure.type === 'analysis' && failure.code === code)?.message;
}

function extractionFailureCodes(hunkFailures: HunkFailure[]): ErrorCode[] | undefined {
  if (
    hunkFailures.length === 0
    || !hunkFailures.every(
      (failure) => failure.type === 'extraction' && isExtractionErrorCode(failure.code),
    )
  ) {
    return undefined;
  }
  return [...new Set(hunkFailures.map((failure) => failure.code))];
}

function summarizeRunFailure(args: {
  totalHunks: number;
  hunkFailures: HunkFailure[];
  circuitBreaker?: ProviderFailureCircuitBreaker;
  runtime?: SkillRunnerOptions['runtime'];
  scope?: object;
}): { code: ErrorCode; message: string; providerContext?: ProviderErrorContext } {
  const { totalHunks, hunkFailures, circuitBreaker, runtime } = args;
  const circuitReason = circuitBreaker?.reason;
  if (circuitReason) {
    const providerContext = circuitBreaker.providerContextFor(args.scope);
    return { code: circuitReason.code, message: circuitReason.message, providerContext };
  }
  if (allAnalysisFailuresHaveCode(hunkFailures, 'auth_failed')) {
    return {
      code: 'auth_failed',
      message: 'Authentication failed. Warden stopped early.',
    };
  }
  if (allAnalysisFailuresHaveCode(hunkFailures, 'invalid_model_selector')) {
    return {
      code: 'invalid_model_selector',
      message: firstAnalysisFailureMessage(hunkFailures, 'invalid_model_selector') ?? 'Invalid Pi model selector.',
    };
  }
  if (allAnalysisFailuresHaveCode(hunkFailures, 'provider_unavailable')) {
    return {
      code: 'provider_unavailable',
      message: `Provider unavailable: all ${totalHunks} chunk${totalHunks === 1 ? '' : 's'} failed to analyze. Warden stopped early.`,
    };
  }
  const extractionCodes = extractionFailureCodes(hunkFailures);
  const primaryExtractionCode = extractionCodes?.[0];
  if (primaryExtractionCode) {
    return {
      code: primaryExtractionCode,
      message: `Findings extraction failed for all ${totalHunks} chunk${totalHunks === 1 ? '' : 's'} (${extractionCodes.join(', ')}).`,
    };
  }
  return {
    code: 'all_hunks_failed',
    message:
      `All ${totalHunks} chunk${totalHunks === 1 ? '' : 's'} failed to analyze. ` +
      `This usually indicates an authentication problem. ` +
      ((runtime ?? 'pi') === 'claude'
        ? `Verify WARDEN_ANTHROPIC_API_KEY is set correctly, or run 'claude login' when using the Claude runtime without an API key.`
        : `Verify WARDEN_MODEL and the WARDEN-prefixed provider API key for that model are set correctly.`),
  };
}

/**
 * Write a log-mode message to stderr with timestamp prefix.
 * Used for non-TTY / plain output.
 */
function logPlain(message: string): void {
  console.error(`[${timestamp()}] warden: ${message}`);
}

/**
 * Write a debug-level message to stderr.
 * Uses chalk.dim formatting in TTY mode, timestamped "DEBUG:" prefix otherwise.
 */
function debugLog(mode: OutputMode, message: string): void {
  if (mode.isTTY) {
    console.error(chalk.dim(`[debug] ${message}`));
  } else {
    logPlain(`DEBUG: ${message}`);
  }
}

/**
 * Format a finding's location as a compact string, falling back to 'unknown'.
 */
function findingLocation(finding: Finding): string {
  if (!finding.location) return 'unknown';
  return formatLocation(finding.location.path, finding.location.startLine, finding.location.endLine);
}

function findingSummary(finding: Finding): string {
  return `${findingLocation(finding)}: ${finding.title}`;
}

function formatFindingProcessingEvent(event: FindingProcessingEvent): string {
  const reason = event.reason ? ` (${event.reason})` : '';
  const replacement = event.replacement ? ` -> ${findingSummary(event.replacement)}` : '';
  return `${event.stage}:${event.action} ${findingSummary(event.finding)}${replacement}${reason}`;
}

/**
 * State of a file being processed by a skill.
 */
export interface FileState {
  filename: string;
  status: 'pending' | 'running' | 'done' | 'skipped';
  currentHunk: number;
  totalHunks: number;
  findings: Finding[];
  usage?: UsageStats;
  durationMs?: number;
}

/**
 * State of a skill being executed.
 */
export interface SkillState {
  name: string;
  displayName: string;
  status: 'pending' | 'running' | 'done' | 'skipped' | 'error';
  startTime?: number;
  durationMs?: number;
  files: FileState[];
  findings: Finding[];
  usage?: UsageStats;
  auxiliaryUsage?: AuxiliaryUsageMap;
  error?: string;
}

/**
 * Result from running a skill task.
 */
export interface SkillTaskResult {
  name: string;
  report?: SkillReport;
  failOn?: SeverityThreshold;
  minConfidence?: ConfidenceThreshold;
  error?: unknown;
}

/**
 * Options for creating a skill task.
 */
export interface SkillTaskOptions {
  name: string;
  displayName?: string;
  triggerName?: string;
  failOn?: SeverityThreshold;
  minConfidence?: ConfidenceThreshold;
  /** Resolve the skill definition (may be async for loading) */
  resolveSkill: () => Promise<SkillDefinition>;
  /** The event context with files to analyze */
  context: EventContext;
  /** Options passed to the runner */
  runnerOptions?: SkillRunnerOptions;
  /** Set for a plugin reviewer. The task runs the plugin instead of `resolveSkill`. */
  reviewer?: ReviewerTask;
}

/** What a plugin reviewer task needs besides the shared runner options. */
export interface ReviewerTask extends Pick<ReviewerRunOptions, 'pluginOptions' | 'settings' | 'filters'> {
  /** Load the plugin. Warden loads each plugin once per run, so this is cheap after config load. */
  load: () => Promise<LoadedPlugin>;
}

/**
 * Options for running skill tasks.
 */
export interface RunTasksOptions {
  mode: OutputMode;
  verbosity: Verbosity;
  concurrency: number;
  /** Controller that fires when fail-fast detects a finding. Created by caller. */
  failFastController?: AbortController;
  /** Hook fired after each skill finishes; used by the CLI to stream JSONL to disk. */
  onSkillComplete?: (report: SkillReport) => void;
  /** Hook fired after each chunk finishes; used by the CLI to stream JSONL to disk. */
  onChunkComplete?: (skillName: string, chunk: ChunkAnalysisResult) => void;
}

/**
 * Callbacks for reporting skill execution progress to the UI.
 */
export interface SkillProgressCallbacks {
  onSkillStart: (skill: SkillState) => void;
  onSkillUpdate: (name: string, updates: Partial<SkillState>) => void;
  onFileUpdate: (skillName: string, filename: string, updates: Partial<FileState>) => void;
  /** Called when a hunk analysis starts (one SDK invocation per hunk) */
  onHunkStart?: (skillName: string, filename: string, hunkNum: number, totalHunks: number, lineRange: string) => void;
  onChunkComplete?: (skillName: string, chunk: ChunkAnalysisResult) => void;
  onSkillComplete: (name: string, report: SkillReport) => void;
  onSkillSkipped: (name: string) => void;
  onSkillError: (name: string, error: string) => void;
  /** Called when a prompt exceeds the large prompt threshold */
  onLargePrompt?: (skillName: string, filename: string, lineRange: string, chars: number, estimatedTokens: number) => void;
  /** Called with prompt size info in debug mode */
  onPromptSize?: (skillName: string, filename: string, lineRange: string, systemChars: number, userChars: number, totalChars: number, estimatedTokens: number) => void;
  /** Called with extraction result details (debug mode) */
  onExtractionResult?: (skillName: string, filename: string, lineRange: string, findingsCount: number, method: 'regex' | 'llm' | 'none') => void;
  /** Called when findings are dropped, revised, merged, or stripped after analysis */
  onFindingProcessing?: (skillName: string, event: FindingProcessingEvent) => void;
  /** Called when hunk analysis fails (SDK error, API error, abort) */
  onHunkFailed?: (skillName: string, filename: string, lineRange: string, error: string) => void;
  /** Called when findings extraction fails (both regex and LLM fallback failed) */
  onExtractionFailure?: (skillName: string, filename: string, lineRange: string, error: string, preview: string) => void;
  /** Called when a retry attempt is made */
  onRetry?: (skillName: string, filename: string, lineRange: string, attempt: number, maxRetries: number, error: string, delayMs: number) => void;
}

/**
 * Run a single skill task.
 */
export async function runSkillTask(
  options: SkillTaskOptions,
  callbacks: SkillProgressCallbacks,
  sharedAnalysisQueue?: AsyncWorkQueue,
): Promise<SkillTaskResult> {
  const {
    name,
    displayName = name,
    triggerName,
    failOn,
    minConfidence,
    resolveSkill,
    context,
    runnerOptions: configuredRunnerOptions = {},
  } = options;
  // This clone's identity scopes circuit-breaker provider diagnostics to this skill run.
  const runnerOptions: SkillRunnerOptions = { ...configuredRunnerOptions };
  const taskConcurrency = runnerOptions.parallel === false
    ? 1
    : runnerOptions.concurrency ?? DEFAULT_ANALYSIS_CONCURRENCY;
  const analysisQueue = sharedAnalysisQueue ?? new AsyncWorkQueue(taskConcurrency);
  if (options.reviewer) {
    return runReviewerTask(options, options.reviewer, callbacks, runnerOptions, analysisQueue);
  }

  return Sentry.startSpan(
    { op: 'skill.run', name: `run ${displayName}` },
    async (span) => {
      span.setAttribute('gen_ai.agent.name', displayName);
      if (triggerName) {
        span.setAttribute('warden.trigger.name', triggerName);
      }
      const files = context.pullRequest?.files ?? [];
      span.setAttribute('warden.file.count', files.length);
      logger.info(logger.fmt`Skill execution started: ${displayName}`, {
        'warden.file.count': files.length,
      });

      const startTime = Date.now();
      const runtime = runnerOptions.runtime ?? 'pi';
      // Mirror of the inner-scope `skill` so the outer catch can use
      // report.skill when resolveSkill succeeded but a later step threw.
      // Stays undefined only if resolveSkill itself failed.
      let resolvedSkillName: string | undefined;
      let resolvedModel: string | undefined;

      try {
        let skill: SkillDefinition;
        try {
          skill = await resolveSkill();
          resolvedSkillName = skill.name;
          span.setAttribute('gen_ai.agent.name', skill.name);
        } catch (err) {
          if (err instanceof WardenAuthenticationError) throw err;
          const message = err instanceof Error ? err.message : String(err);
          throw new SkillRunnerError(message, { cause: err, code: 'skill_resolution_failed' });
        }

        // File progress starts when the review sends its first chunk to the agent.
        let fileStates: FileState[] = [];
        let reviewStarted = false;
        const fileStartTimes = new Map<string, number>();
        const stateFor = (filename: string): FileState | undefined =>
          fileStates.find((state) => state.filename === filename);
        const finishFile = (state: FileState): void => {
          const fileStart = fileStartTimes.get(state.filename);
          const aborted = runnerOptions.abortController?.signal.aborted ?? false;
          const noWork = !state.usage || (state.usage.inputTokens === 0 && state.usage.outputTokens === 0);
          state.status = (aborted && noWork) ? 'skipped' : 'done';
          callbacks.onFileUpdate(name, state.filename, {
            status: state.status,
            findings: state.findings,
            usage: state.usage,
            durationMs: fileStart === undefined ? 0 : Date.now() - fileStart,
          });
        };

        const skillCallbacks: SkillRunnerCallbacks = {
          skillStartTime: startTime,
          onReviewStart: (files) => {
            reviewStarted = true;
            fileStates = files.map((file) => ({
              filename: file.filename,
              status: 'pending',
              currentHunk: 0,
              totalHunks: file.chunks,
              findings: [],
            }));
            callbacks.onSkillStart({
              name,
              displayName,
              status: 'running',
              startTime,
              files: fileStates,
              findings: [],
            });
          },
          onHunkStart: (filename, hunkNum, totalHunks, lineRange) => {
            if (!fileStartTimes.has(filename)) {
              fileStartTimes.set(filename, Date.now());
              const state = stateFor(filename);
              if (state) state.status = 'running';
              callbacks.onFileUpdate(name, filename, { status: 'running', totalHunks });
            }
            callbacks.onHunkStart?.(name, filename, hunkNum, totalHunks, lineRange);
          },
          onHunkComplete: (filename, _hunkNum, findings, usage) => {
            const current = stateFor(filename);
            if (!current) return;
            current.currentHunk++;
            current.findings.push(...findings);
            current.usage = current.usage ? aggregateUsage([current.usage, usage]) : { ...usage };
            callbacks.onFileUpdate(name, filename, { currentHunk: current.currentHunk, usage: current.usage });
          },
          onFileComplete: (filename) => {
            const state = stateFor(filename);
            if (state) finishFile(state);
          },
          onLargePrompt: callbacks.onLargePrompt
            && ((filename, lineRange, chars, tokens) => callbacks.onLargePrompt?.(name, filename, lineRange, chars, tokens)),
          onPromptSize: callbacks.onPromptSize
            && ((filename, lineRange, system, user, total, tokens) => callbacks.onPromptSize?.(name, filename, lineRange, system, user, total, tokens)),
          onExtractionResult: callbacks.onExtractionResult
            && ((filename, lineRange, count, method) => callbacks.onExtractionResult?.(name, filename, lineRange, count, method)),
          onChunkComplete: callbacks.onChunkComplete && ((chunk) => callbacks.onChunkComplete?.(skill.name, chunk)),
          onHunkFailed: callbacks.onHunkFailed
            && ((filename, lineRange, error) => callbacks.onHunkFailed?.(name, filename, lineRange, error)),
          onExtractionFailure: callbacks.onExtractionFailure
            && ((filename, lineRange, error, preview) => callbacks.onExtractionFailure?.(name, filename, lineRange, error, preview)),
          onRetry: callbacks.onRetry
            && ((filename, lineRange, attempt, maxRetries, error, delayMs) => callbacks.onRetry?.(name, filename, lineRange, attempt, maxRetries, error, delayMs)),
          onFindingProcessing: (event) => callbacks.onFindingProcessing?.(name, event),
        };

        // A skill runs through the same reviewer loop as a plugin; the shared queue limits model calls.
        const { report, failure } = await reviewSkill(skill, context, {
          ...runnerOptions,
          analysisQueue,
          callbacks: skillCallbacks,
          span,
        });
        resolvedModel = report.model;

        if (!reviewStarted) {
          span.setAttribute('warden.finding.count', 0);
          callbacks.onSkillSkipped(name);
          // Also fire onSkillComplete so the incremental JSONL writer records the skipped skill.
          callbacks.onSkillComplete(name, report);
          return { name, report, failOn, minConfidence };
        }

        for (const state of fileStates) {
          if (state.status === 'running') finishFile(state);
          else if (state.status === 'pending') callbacks.onFileUpdate(name, state.filename, { status: 'skipped' });
        }

        const duration = Date.now() - startTime;
        const aborted = runnerOptions.abortController?.signal.aborted ?? false;
        if (failure && (runnerOptions.circuitBreaker?.reason || !aborted)) {
          const error = summarizeRunFailure({
            totalHunks: failure.slices,
            hunkFailures: failure.hunkFailures,
            circuitBreaker: runnerOptions.circuitBreaker,
            runtime: runnerOptions.runtime,
            scope: failure.scope,
          });
          const errorReport: SkillReport = {
            ...report,
            summary: `${skill.name}: failed (${error.code})`,
            findings: [],
            durationMs: duration,
            failedHunks: report.failedHunks ?? 0,
            error: {
              code: error.code,
              message: error.message,
              timestamp: new Date().toISOString(),
            },
          };
          span.setAttribute('warden.finding.count', 0);
          callbacks.onSkillError(name, error.message);
          // Mirror the success path: emit a final completion event with the
          // (errored) report so terminal renderers print the per-skill
          // summary line.
          callbacks.onSkillUpdate(name, {
            status: 'error',
            durationMs: duration,
            findings: [],
            usage: errorReport.usage,
            auxiliaryUsage: errorReport.auxiliaryUsage,
          });
          callbacks.onSkillComplete(name, errorReport);
          // Carry a typed error alongside the report so consumers that re-throw
          // (action executor, Sentry.captureException) preserve the ErrorCode.
          const runnerError = new SkillRunnerError(error.message, {
            code: error.code,
            providerContext: error.providerContext,
            hunkFailures: failure.hunkFailures,
          });
          return { name, report: errorReport, error: runnerError, failOn, minConfidence };
        }

        report.durationMs = duration;
        span.setAttribute('warden.finding.count', report.findings.length);
        logger.info(logger.fmt`Skill execution complete: ${displayName}`, {
          'warden.finding.count': report.findings.length,
          'duration_ms': report.durationMs,
        });

        // Notify skill complete
        callbacks.onSkillUpdate(name, {
          status: 'done',
          durationMs: duration,
          findings: report.findings,
          usage: report.usage,
          auxiliaryUsage: report.auxiliaryUsage,
        });
        callbacks.onSkillComplete(name, report);

        return { name, report, failOn, minConfidence };
      } catch (err) {
        const { code, message } = classifyError(err);
        callbacks.onSkillError(name, message);
        // Use the resolved skill name when available so JSONL output matches
        // the success path's identifier. Falls back to the trigger name only
        // when resolveSkill itself threw.
        const skillName = resolvedSkillName ?? name;
        const errorReport: SkillReport = {
          skill: skillName,
          summary: `${skillName}: failed (${code})`,
          findings: [],
          durationMs: Date.now() - startTime,
          model: resolvedModel ?? runnerOptions?.model,
          runtime,
          error: { code, message, timestamp: new Date().toISOString() },
        };
        span.setAttribute('warden.finding.count', 0);
        // Mirror the success / all-hunks-fail paths: emit a final completion
        // event so non-TTY (log-mode) renderers print a per-skill summary
        // line for the failure. Without this, log mode shows only the
        // bare error string with no timing or duration.
        callbacks.onSkillUpdate(name, {
          status: 'error',
          durationMs: errorReport.durationMs,
          findings: [],
        });
        callbacks.onSkillComplete(name, errorReport);
        return { name, report: errorReport, error: err, failOn, minConfidence };
      }
    },
  );
}

/** Run a plugin reviewer as a task. `runReviewer` owns the span, metrics, and report. */
async function runReviewerTask(
  options: SkillTaskOptions,
  reviewer: ReviewerTask,
  callbacks: SkillProgressCallbacks,
  runnerOptions: SkillRunnerOptions,
  analysisQueue: AsyncWorkQueue,
): Promise<SkillTaskResult> {
  const { name, displayName = name, triggerName, failOn, minConfidence, context } = options;
  const startTime = Date.now();
  callbacks.onSkillStart({ name, displayName, status: 'running', startTime, files: [], findings: [] });
  try {
    const { plugin, version } = await reviewer.load();
    const report = await runReviewer(plugin, context, {
      ...runnerOptions,
      analysisQueue,
      triggerName,
      pluginOptions: reviewer.pluginOptions,
      pluginVersion: version,
      settings: reviewer.settings,
      filters: reviewer.filters,
      onLog: (line) => logger.info(logger.fmt`${displayName}: ${line}`),
      callbacks: {
        ...runnerOptions.callbacks,
        onFindingProcessing: (event) => callbacks.onFindingProcessing?.(name, event),
      },
    });
    callbacks.onSkillUpdate(name, {
      status: 'done',
      durationMs: report.durationMs,
      findings: report.findings,
      usage: report.usage,
      auxiliaryUsage: report.auxiliaryUsage,
    });
    callbacks.onSkillComplete(name, report);
    return { name, report, failOn, minConfidence };
  } catch (err) {
    const { code, message } = classifyError(err);
    callbacks.onSkillError(name, message);
    const errorReport: SkillReport = {
      skill: name,
      summary: `${name}: failed (${code})`,
      findings: [],
      durationMs: Date.now() - startTime,
      model: runnerOptions.model,
      runtime: runnerOptions.runtime ?? 'pi',
      error: { code, message, timestamp: new Date().toISOString() },
    };
    callbacks.onSkillUpdate(name, { status: 'error', durationMs: errorReport.durationMs, findings: [] });
    callbacks.onSkillComplete(name, errorReport);
    return { name, report: errorReport, error: err, failOn, minConfidence };
  }
}

/**
 * Create default progress callbacks for console output.
 * In TTY mode: colored icons, chalk formatting.
 * In non-TTY/log mode: timestamped lines with finding details.
 */
export function createDefaultCallbacks(
  tasks: SkillTaskOptions[],
  mode: OutputMode,
  verbosity: Verbosity
): SkillProgressCallbacks {
  /** Resolve the display name for a skill, falling back to the raw name. */
  function displayNameFor(name: string): string {
    return tasks.find((t) => t.name === name)?.displayName ?? name;
  }

  /** Track per-skill skipped file counts for collapsed summary in non-TTY mode. */
  const skippedCounts = new Map<string, number>();

  // Skipped skills also fire onSkillComplete (for the JSONL writer).
  // Suppress the duplicate "completed" line for those names.
  const skippedSkills = new Set<string>();

  return {
    onSkillStart: (skill) => {
      if (verbosity === Verbosity.Quiet) return;
      if (!mode.isTTY) {
        const fileCount = skill.files.length;
        logPlain(`Running ${displayNameFor(skill.name)} (${fileCount} ${pluralize(fileCount, 'file')})...`);
      }
    },
    onSkillUpdate: () => { /* no-op for default callbacks */ },
    onFileUpdate: (_skillName, filename, updates) => {
      if (updates.status === 'skipped') {
        skippedCounts.set(_skillName, (skippedCounts.get(_skillName) ?? 0) + 1);
        return;
      }
      if (verbosity === Verbosity.Quiet || mode.isTTY) return;
      if (updates.status !== 'done') return;
      const duration = updates.durationMs !== undefined ? formatDuration(updates.durationMs) : '?';
      const cost = updates.usage ? ` ${formatCost(updates.usage.costUSD)}` : '';
      const n = updates.findings?.length ?? 0;
      const suffix = n > 0 ? ` ${n} ${pluralize(n, 'finding')}` : '';
      logPlain(`  ${displayNameFor(_skillName)} > ${filename} done ${duration}${cost}${suffix}`);
    },
    onHunkStart: (skillName, filename, hunkNum, totalHunks, lineRange) => {
      if (verbosity === Verbosity.Quiet || mode.isTTY) return;
      logPlain(`  ${displayNameFor(skillName)} > ${filename} [${hunkNum}/${totalHunks}] ${lineRange}`);
    },
    onSkillComplete: (name, report) => {
      if (verbosity === Verbosity.Quiet) return;
      if (skippedSkills.has(name)) return;
      const displayName = displayNameFor(name);

      // Errored runs render as failures, not as misleading "completed -
      // 0 findings" lines with a green checkmark. onSkillError already
      // printed the error message; this line carries timing only.
      if (report.error) {
        if (mode.isTTY) {
          const duration = report.durationMs !== undefined ? ` ${chalk.dim(`[${formatDuration(report.durationMs)}]`)}` : '';
          console.error(`${chalk.red('✗')} ${displayName}${duration} ${chalk.red(`(${report.error.code})`)}`);
        } else {
          const duration = report.durationMs !== undefined ? formatDuration(report.durationMs) : '?';
          logPlain(`${displayName} failed in ${duration} (${report.error.code})`);
        }
        return;
      }

      if (mode.isTTY) {
        const duration = report.durationMs !== undefined ? ` ${chalk.dim(`[${formatDuration(report.durationMs)}]`)}` : '';
        console.error(`${chalk.green(ICON_CHECK)} ${displayName}${duration}`);

        // Debug: log finding details
        if (verbosity >= Verbosity.Debug && report.findings.length > 0) {
          for (const finding of report.findings) {
            debugLog(mode, `${formatSeverityPlain(finding.severity)} ${findingLocation(finding)}: ${finding.title}`);

          }
        }
      } else {
        // Log mode: timestamped completion with duration and finding summary
        const duration = report.durationMs !== undefined ? formatDuration(report.durationMs) : '?';
        const counts = countBySeverity(report.findings);
        const summary = formatFindingCountsPlain(counts);
        logPlain(`${displayName} completed in ${duration} - ${summary}`);

        // Show per-finding lines at Verbose+ verbosity in log mode
        // (the final report already shows findings with full detail)
        if (verbosity >= Verbosity.Verbose) {
          for (const finding of report.findings) {
            logPlain(`  ${formatSeverityPlain(finding.severity)} ${findingLocation(finding)}: ${finding.title}`);

          }
        }

        const skipped = skippedCounts.get(name) ?? 0;
        if (skipped > 0) {
          logPlain(`  ${skipped} ${pluralize(skipped, 'file')} skipped`);
        }
      }
    },
    onSkillSkipped: (name) => {
      skippedSkills.add(name);
      if (verbosity === Verbosity.Quiet) return;
      const displayName = displayNameFor(name);
      if (mode.isTTY) {
        console.error(`${chalk.yellow(ICON_SKIPPED)} ${displayName} ${chalk.dim('[skipped]')}`);
      } else {
        logPlain(`${displayName} skipped`);
      }
    },
    onSkillError: (name, error) => {
      if (verbosity === Verbosity.Quiet) return;
      const displayName = displayNameFor(name);
      if (mode.isTTY) {
        console.error(`${chalk.red('\u2717')} ${displayName} - ${chalk.red(error)}`);
      } else {
        logPlain(`ERROR: ${displayName} - ${error}`);
        const skipped = skippedCounts.get(name) ?? 0;
        if (skipped > 0) {
          logPlain(`  ${skipped} ${pluralize(skipped, 'file')} skipped`);
        }
      }
    },
    // Warn about large prompts (always shown unless quiet)
    onLargePrompt: (_skillName, filename, lineRange, chars, estimatedTokens) => {
      if (verbosity === Verbosity.Quiet) return;
      const location = `${filename}:${lineRange}`;
      const size = `${Math.round(chars / 1000)}k chars (~${Math.round(estimatedTokens / 1000)}k tokens)`;
      if (mode.isTTY) {
        console.error(`${chalk.yellow(figures.warning)}  Large prompt for ${location}: ${size}`);
      } else {
        logPlain(`WARN: Large prompt for ${location}: ${size}`);
      }
    },
    // Debug mode: show prompt sizes
    onPromptSize: verbosity >= Verbosity.Debug
      ? (_skillName, filename, lineRange, systemChars, userChars, totalChars, estimatedTokens) => {
          const location = `${filename}:${lineRange}`;
          debugLog(mode, `Prompt for ${location}: system=${systemChars}, user=${userChars}, total=${totalChars} chars (~${estimatedTokens} tokens)`);
        }
      : undefined,
    // Debug mode: show extraction results
    onExtractionResult: verbosity >= Verbosity.Debug
      ? (_skillName, filename, lineRange, findingsCount, method) => {
          debugLog(mode, `Extracted ${findingsCount} ${pluralize(findingsCount, 'finding')} from ${filename}:${lineRange} via ${method}`);
        }
      : undefined,
    onFindingProcessing: verbosity >= Verbosity.Debug
      ? (_skillName, event) => {
          debugLog(mode, formatFindingProcessingEvent(event));
        }
      : undefined,
    // Verbose mode: show per-hunk analysis failures (spec: event #16 hunk_failed)
    onHunkFailed: verbosity >= Verbosity.Verbose
      ? (_skillName, filename, lineRange, error) => {
          const location = `${filename}:${lineRange}`;
          if (mode.isTTY) {
            console.error(`${chalk.yellow(figures.warning)}  Chunk failed: ${location} ${chalk.dim(`\u2014 ${error}`)}`);
          } else {
            logPlain(`WARN: Chunk failed: ${location} \u2014 ${error}`);
          }
        }
      : undefined,
    // Verbose mode: show per-hunk extraction failures (spec: event #17 extraction_failure)
    onExtractionFailure: verbosity >= Verbosity.Verbose
      ? (_skillName, filename, lineRange, error, preview) => {
          const location = `${filename}:${lineRange}`;
          if (mode.isTTY) {
            console.error(`${chalk.yellow(figures.warning)}  Extraction failed: ${location} ${chalk.dim(`\u2014 ${describeExtractionError(error)}`)}`);
            if (verbosity >= Verbosity.Debug && preview) {
              debugLog(mode, `  Output preview: ${preview.slice(0, 200)}`);
            }
          } else {
            logPlain(`WARN: Extraction failed: ${location} \u2014 ${describeExtractionError(error)}`);
            if (verbosity >= Verbosity.Debug && preview) {
              logPlain(`DEBUG: Output preview: ${preview.slice(0, 200)}`);
            }
          }
        }
      : undefined,
    // Verbose mode: show retry attempts (spec: event #18 retry)
    onRetry: verbosity >= Verbosity.Verbose
      ? (_skillName, filename, lineRange, attempt, maxRetries, error, delayMs) => {
          const location = `${filename}:${lineRange}`;
          const retryInfo = `attempt ${attempt}/${maxRetries}`;
          const delay = delayMs > 0 ? `, retrying in ${Math.round(delayMs / 1000)}s` : '';
          if (mode.isTTY) {
            debugLog(mode, `Retry ${location} (${retryInfo}${delay}): ${error}`);
          } else {
            logPlain(`WARN: Retry ${location} (${retryInfo}${delay}): ${error}`);
          }
        }
      : undefined,
  };
}

/**
 * Share abort/circuit state across task runner options.
 */
export function composeTasksWithFailFast(
  tasks: SkillTaskOptions[],
  failFastController?: AbortController,
  circuitBreaker?: ProviderFailureCircuitBreaker,
  circuitAbortController?: AbortController,
): SkillTaskOptions[] {
  if (!failFastController && !circuitBreaker && !circuitAbortController) return tasks;

  const sharedAbortController = new AbortController();
  const taskControllers = new Set<AbortController>();
  const composedTaskControllers = new WeakMap<AbortController, AbortController>();

  const abortAll = () => {
    sharedAbortController.abort();
    for (const controller of taskControllers) {
      controller.abort();
    }
  };

  for (const source of [failFastController, circuitAbortController]) {
    if (!source) continue;
    if (source.signal.aborted) {
      abortAll();
    } else {
      source.signal.addEventListener('abort', abortAll, { once: true });
    }
  }

  const composeAbortController = (taskController: AbortController | undefined): AbortController => {
    if (!taskController) return sharedAbortController;

    const cached = composedTaskControllers.get(taskController);
    if (cached) return cached;

    const composed = new AbortController();
    composedTaskControllers.set(taskController, composed);
    taskControllers.add(composed);

    const abortTask = () => composed.abort();

    if (sharedAbortController.signal.aborted || taskController.signal.aborted) {
      abortTask();
    } else {
      taskController.signal.addEventListener('abort', abortTask, { once: true });
    }

    return composed;
  };

  return tasks.map((task) => ({
    ...task,
    runnerOptions: {
      ...task.runnerOptions,
      abortController: composeAbortController(task.runnerOptions?.abortController),
      circuitBreaker: task.runnerOptions?.circuitBreaker ?? circuitBreaker,
    },
  }));
}

/**
 * Launch all skill tasks in parallel using a shared hunk queue.
 */
export async function runComposedSkillTasks(
  tasks: SkillTaskOptions[],
  callbacks: SkillProgressCallbacks,
  analysisQueue: AsyncWorkQueue,
): Promise<SkillTaskResult[]> {
  const results = await runPool(tasks, tasks.length,
    (task) => runSkillTask(task, callbacks, analysisQueue),
    { shouldAbort: () => tasks[0]?.runnerOptions?.abortController?.signal.aborted ?? false }
  );

  return results;
}

/**
 * Run multiple skill tasks with optional concurrency.
 * Uses callbacks to report progress for Ink rendering.
 */
export async function runSkillTasks(
  tasks: SkillTaskOptions[],
  options: RunTasksOptions,
  callbacks?: SkillProgressCallbacks
): Promise<SkillTaskResult[]> {
  const { mode, verbosity, concurrency, failFastController, onSkillComplete, onChunkComplete } = options;

  const analysisQueue = new AsyncWorkQueue(concurrency);

  const effectiveCallbacks = callbacks ?? createDefaultCallbacks(tasks, mode, verbosity);

  const wrappedCallbacks: SkillProgressCallbacks = {
    ...effectiveCallbacks,
    ...(onSkillComplete || failFastController
      ? {
          onSkillComplete: (name: string, report: SkillReport) => {
            effectiveCallbacks.onSkillComplete(name, report);
            try { onSkillComplete?.(report); } catch { /* streaming hook must not break the run */ }
            if (failFastController && report.findings.length > 0) {
              failFastController.abort();
            }
          },
        }
      : {}),
    ...(onChunkComplete
      ? {
          onChunkComplete: (name: string, chunk: ChunkAnalysisResult) => {
            effectiveCallbacks.onChunkComplete?.(name, chunk);
            try { onChunkComplete(name, chunk); } catch { /* streaming hook must not break the run */ }
          },
        }
      : {}),
  };

  // Output SKILLS header (TTY only - in log mode, "Running..." lines are sufficient)
  if (verbosity !== Verbosity.Quiet && tasks.length > 0 && mode.isTTY) {
    console.error(chalk.bold('SKILLS'));
  }

  const circuitAbortController = new AbortController();
  const circuitBreaker = new ProviderFailureCircuitBreaker({ abortController: circuitAbortController });
  const composedTasks = composeTasksWithFailFast(
    tasks,
    failFastController,
    circuitBreaker,
    circuitAbortController,
  );

  // Listen for abort signal to show interrupt message (non-TTY only; Ink handles TTY)
  const abortSignal = composedTasks[0]?.runnerOptions?.abortController?.signal;
  if (abortSignal && !abortSignal.aborted && !mode.isTTY && verbosity !== Verbosity.Quiet) {
    abortSignal.addEventListener('abort', () => {
      // Only show interrupt message for user SIGINT, not fail-fast
      if (!failFastController?.signal.aborted && !circuitAbortController.signal.aborted) {
        logPlain('Interrupted, finishing up... (press Ctrl+C again to force exit)');
      }
    }, { once: true });
  }

  // Show fail-fast message when triggered (non-TTY only)
  if (failFastController && !mode.isTTY && verbosity !== Verbosity.Quiet) {
    failFastController.signal.addEventListener('abort', () => {
      logPlain('Stopping \u2014 finding detected (--fail-fast)');
    }, { once: true });
  }

  // Launch all skills in parallel; the queue is the sole concurrency gate.
  return runComposedSkillTasks(composedTasks, wrappedCallbacks, analysisQueue);
}
