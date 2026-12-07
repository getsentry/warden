import type { Span } from '@sentry/node';
import { parseWardenPluginOptions, type ReviewFile, type ReviewPullRequest, type ReviewerSettings, type WardenPlugin } from '@sentry/warden-plugin-api';
import type { SkillDefinition } from '../../config/schema.js';
import { Sentry, emitSkillMetrics, ensureLocalTracing } from '../../sentry.js';
import { FindingSchema, type EventContext, type Finding, type HunkFailure, type HunkTrace, type SkillReport, type UsageStats } from '../../types/index.js';
import { allChunksFailedError, generateSummary } from '../analyze.js';
import { SkillRunnerError, mapExtractionErrorCode } from '../errors.js';
import { buildFileReports } from '../report-files.js';
import { aggregateAuxiliaryUsage, aggregateAuxiliaryUsageAttribution, aggregateUsage, emptyUsage, resolveResponseModel } from '../usage.js';
import type { SkillRunnerOptions } from '../types.js';
import { preparePullRequest } from './pull-request.js';
import { createToolkit, emptyLedger, withFindingIds, type ChunkRecord, type ReviewerLedger } from './toolkit.js';

/** Options for running one reviewer. Model and scan settings are the usual runner options. */
export interface ReviewerRunOptions extends SkillRunnerOptions {
  /** Raw `[plugins.<name>.options]`. Checked against the plugin's `options` schema. */
  pluginOptions?: unknown;
  /** Plugin package version, recorded on the trace for third-party plugins. */
  pluginVersion?: string;
  /** Shared settings handed to the reviewer as `warden.settings`. `verification` follows `verifyFindings`. */
  settings?: Omit<ReviewerSettings, 'verification'>;
  /** Trigger path filters already applied to `context`. `readFile` and `search` skip `ignorePaths`. */
  filters?: { paths?: string[]; ignorePaths?: string[] };
  /** Skills already loaded by name, such as the skill a built-in skill reviewer runs. */
  skills?: ReadonlyMap<string, SkillDefinition>;
  /** Files the size limits never skip. */
  alwaysScan?: (filename: string) => boolean;
  /** Set for a SKILL.md skill reviewed by the default loop. Its report has no `plugin` block. */
  skillReviewer?: boolean;
  /** Called for each `warden.log` line. */
  onLog?: (line: string) => void;
  /** A span the caller already started for this run. Without one, Warden starts a `skill.run` span. */
  span?: Span;
}

/** What went wrong when the agent could not review anything: every chunk it tried failed. */
export interface ReviewFailure {
  /** Chunks the agent tried. */
  chunks: number;
  hunkFailures: HunkFailure[];
  traces: HunkTrace[];
  /** The options object the chunks ran with. The circuit breaker files provider errors under it. */
  scope: object;
}

/** A finished review: the report, plus `failure` when the agent could not review anything. */
export interface ReviewOutcome {
  report: SkillReport;
  failure?: ReviewFailure;
  /** Chunks sent to a skill's agent, including ones an abort stopped before they started. */
  reviewedChunks: number;
}

/** Summary for a run with nothing left to review. */
export function emptyRunSummary(
  hunkGate: SkillReport['hunkGate'],
  pluginSelect?: SkillReport['pluginSelect']
): string {
  return (hunkGate?.skippedHunks ?? 0) > 0 || (pluginSelect?.skippedHunks ?? 0) > 0
    ? 'No changes matched the skill gate'
    : 'No code changes to analyze';
}

/** Keep findings that point into a reviewed file. Returns the kept findings and how many were dropped. */
function keepFindingsInFiles(findings: Finding[], paths: ReadonlySet<string>): { kept: Finding[]; dropped: number } {
  const kept: Finding[] = [];
  let dropped = 0;
  for (const finding of findings) {
    if (finding.location && !paths.has(finding.location.path)) {
      dropped++;
      continue;
    }
    const extra = finding.additionalLocations?.filter((location) => paths.has(location.path));
    kept.push(extra && extra.length !== finding.additionalLocations?.length
      ? { ...finding, additionalLocations: extra.length > 0 ? extra : undefined }
      : finding);
  }
  return { kept, dropped };
}

/** Validate the findings a reviewer returned, so a plugin bug fails the run instead of a comment. */
function validateFindings(plugin: WardenPlugin, findings: unknown): Finding[] {
  if (!Array.isArray(findings)) {
    throw new SkillRunnerError(`Warden plugin "${plugin.name}" review must return { findings: [...] }`, { code: 'sdk_error' });
  }
  return withFindingIds(findings).map((finding, index) => {
    const parsed = FindingSchema.safeParse(finding);
    if (!parsed.success) {
      throw new SkillRunnerError(
        `Warden plugin "${plugin.name}" returned an invalid finding at index ${index}: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
        { code: 'sdk_error' },
      );
    }
    return parsed.data;
  });
}

/** Count hunks the reviewer was given but left out of `covered`, ignoring hunks reviewed before. */
function countUncovered(pr: ReviewPullRequest, covered: readonly ReviewFile[] | undefined): number {
  if (!covered) return 0;
  const seen = new Set(covered.flatMap((file) => file.hunks));
  let uncovered = 0;
  for (const file of pr.files) {
    for (const hunk of file.hunks) {
      if (!seen.has(hunk) && !hunk.reviewedBefore) uncovered++;
    }
  }
  return uncovered;
}

/** Turn one reviewed chunk into the failure entry the report lists, if it failed. */
function chunkFailure(chunk: ChunkRecord): HunkFailure | undefined {
  const { result, filename, lineRange } = chunk;
  if (result.failed && result.failureCode !== 'aborted') {
    return {
      type: 'analysis',
      filename,
      lineRange,
      code: result.failureCode ?? 'unknown',
      message: result.failureMessage ?? 'unknown error',
      ...(result.attempts !== undefined ? { attempts: result.attempts } : {}),
    };
  }
  if (result.extractionFailed) {
    return {
      type: 'extraction',
      filename,
      lineRange,
      code: mapExtractionErrorCode(result.extractionError),
      message: result.extractionError ?? 'unknown extraction error',
      ...(result.extractionPreview !== undefined ? { preview: result.extractionPreview } : {}),
    };
  }
  return undefined;
}

/**
 * Per-file timing and usage for the report, from the chunks reviewed in each
 * file. A reviewer that made no chunks lists every file it was given; a skill
 * that made none lists no files, as a skill run always has.
 */
function fileEntries(pr: ReviewPullRequest, ledger: ReviewerLedger, skillReviewer: boolean): { filename: string; durationMs?: number; usage?: UsageStats }[] {
  const touched = pr.files.filter((file) => ledger.plannedChunks.has(file.path) || ledger.chunks.some((c) => c.filename === file.path));
  if (touched.length === 0) return skillReviewer ? [] : pr.files.map((file) => ({ filename: file.path }));
  return touched.map((file) => {
    const chunks = ledger.chunks.filter((chunk) => chunk.filename === file.path);
    if (chunks.length === 0) return { filename: file.path, durationMs: 0 };
    const start = Math.min(...chunks.map((chunk) => chunk.startedAt));
    const end = Math.max(...chunks.map((chunk) => chunk.startedAt + chunk.durationMs));
    return { filename: file.path, durationMs: end - start, usage: aggregateUsage(chunks.map((chunk) => chunk.result.usage)) };
  });
}

/**
 * Review a pull request with one reviewer and return its report, so the rest
 * of Warden (comments, check runs, dedupe, incremental review) treats every
 * reviewer the same. Warden applies ignore rules and size limits before the
 * reviewer runs, and checks its findings and drops ones that point outside
 * the reviewed files after it returns. The caller applies trigger path
 * filters to `context`. When every chunk the agent tried failed, the outcome
 * has a `failure` and its report has no findings.
 */
export async function reviewWith(
  plugin: WardenPlugin,
  context: EventContext,
  options: ReviewerRunOptions = {}
): Promise<ReviewOutcome> {
  const pluginOptions = parseWardenPluginOptions(plugin, options.pluginOptions);
  if (options.captureTraces) {
    ensureLocalTracing();
  }

  const attributes = {
    'gen_ai.agent.name': plugin.name,
    ...(options.skillReviewer ? {} : { 'warden.plugin.name': plugin.name }),
    ...(options.pluginVersion ? { 'warden.plugin.version': options.pluginVersion } : {}),
    ...(options.triggerName ? { 'warden.trigger.name': options.triggerName } : {}),
    'warden.file.count': context.pullRequest?.files.length ?? 0,
  };
  const run = async (span: Span): Promise<ReviewOutcome> => {
      const startTime = Date.now();
      const runner: SkillRunnerOptions = { ...options, abortController: options.abortController ?? new AbortController() };
      const prepared = preparePullRequest(context, {
        ignore: options.ignore,
        scan: options.scan,
        chunking: options.chunking,
        skipHunks: options.skipHunks,
        alwaysScan: options.alwaysScan,
      });
      const { pr } = prepared;
      const settings: ReviewerSettings = { ...options.settings, verification: { enabled: options.verifyFindings !== false } };
      const ledger = emptyLedger();
      const runtime = options.runtime ?? 'pi';
      const pluginBlock = (dropped: number, uncovered: number): Pick<SkillReport, 'plugin'> => options.skillReviewer
        ? {}
        : { plugin: { name: plugin.name, ...(options.pluginVersion ? { version: options.pluginVersion } : {}), droppedFindings: dropped, uncoveredHunks: uncovered } };

      const warden = createToolkit({
        plugin,
        options: pluginOptions,
        context,
        files: pr.files,
        origins: prepared.origins,
        filters: options.filters,
        settings,
        runner,
        ledger,
        skills: options.skills,
        onLog: options.onLog,
      });

      const result = pr.files.length > 0 ? await plugin.review(pr, warden) : { findings: [] };
      const findings = validateFindings(plugin, result?.findings);
      const { kept, dropped } = keepFindingsInFiles(findings, new Set(pr.files.map((file) => file.path)));
      if (dropped > 0) warden.log(`Warden dropped ${dropped} findings that point outside the changed files`);
      const uncoveredHunks = countUncovered(pr, result.covered);

      const chunks = [...ledger.chunks].sort((a, b) => a.order - b.order);
      const hunkFailures = chunks.flatMap((chunk) => chunkFailure(chunk) ?? []);
      const failedHunks = hunkFailures.filter((failure) => failure.type === 'analysis').length;
      const failedExtractions = hunkFailures.length - failedHunks;
      const traces = chunks.flatMap((chunk) => (chunk.result.trace ? [chunk.result.trace] : []));
      const rejections = ledger.verifierRejections;
      const auxiliaryUsage = aggregateAuxiliaryUsage(ledger.auxiliaryUsage);
      const auxiliaryAttribution = aggregateAuxiliaryUsageAttribution(ledger.auxiliaryUsage);
      const gate = ledger.gate;
      const hunkGate = gate.ran ? { skippedHunks: gate.skippedChunks, pushScoped: gate.pushScoped } : undefined;
      const files = fileEntries(pr, ledger, options.skillReviewer === true);
      const usedModels = chunks.length > 0 || ledger.agentUsage.length > 0 || ledger.auxiliaryUsage.length > 0;

      const report: SkillReport = {
        skill: plugin.name,
        summary: !usedModels && kept.length === 0 ? emptyRunSummary(hunkGate) : generateSummary(plugin.name, kept),
        findings: kept,
        usage: usedModels ? aggregateUsage([...ledger.agentUsage, ...chunks.map((chunk) => chunk.result.usage)]) : emptyUsage(),
        durationMs: Date.now() - startTime,
        model: resolveResponseModel(ledger.responseModels, options.model),
        runtime,
        ...(files.length > 0 && { files: buildFileReports(files, kept) }),
        ...pluginBlock(dropped, uncoveredHunks),
        ...(prepared.skippedFiles.length > 0 && { skippedFiles: prepared.skippedFiles }),
        ...(hunkGate && { hunkGate }),
        ...(failedHunks > 0 && { failedHunks }),
        ...(failedExtractions > 0 && { failedExtractions }),
        ...(hunkFailures.length > 0 && { hunkFailures }),
        ...(options.captureTraces && traces.length > 0 && { traces }),
        ...(auxiliaryUsage && { auxiliaryUsage }),
        ...(auxiliaryAttribution && { auxiliaryUsageAttribution: auxiliaryAttribution }),
        ...(rejections.length > 0 && {
          verifierRejections: {
            count: rejections.reduce((total, r) => total + r.count, 0),
            reasons: rejections.flatMap((r) => r.reasons),
          },
        }),
      };
      span.setAttribute('warden.finding.count', kept.length);
      if (!options.skillReviewer) {
        span.setAttribute('warden.plugin.dropped_findings', dropped);
        span.setAttribute('warden.plugin.uncovered_hunks', uncoveredHunks);
      }

      const rawFindings = chunks.reduce((total, chunk) => total + chunk.result.findings.length, 0);
      const reviewedChunks = ledger.chunkCalls;
      const failed = rawFindings === 0 && kept.length === 0 && hunkFailures.length > 0
        && (options.circuitBreaker?.reason !== undefined || hunkFailures.length === reviewedChunks);
      if (failed) {
        return { report, reviewedChunks, failure: { chunks: reviewedChunks, hunkFailures, traces, scope: runner } };
      }
      emitSkillMetrics(report);
      return { report, reviewedChunks };
  };

  if (options.span) {
    options.span.setAttributes(attributes);
    return run(options.span);
  }
  return Sentry.startSpan({ op: 'skill.run', name: `run ${plugin.name}`, attributes }, run);
}

/**
 * Run a reviewer and return its report. Throws when the agent could not
 * review anything, the same way a skill run always has.
 */
export async function runReviewer(
  plugin: WardenPlugin,
  context: EventContext,
  options: ReviewerRunOptions = {}
): Promise<SkillReport> {
  const { report, failure } = await reviewWith(plugin, context, options);
  if (failure) {
    const error = allChunksFailedError({
      chunks: failure.chunks,
      failures: failure.hunkFailures.length,
      findings: 0,
      hunkFailures: failure.hunkFailures,
      traces: failure.traces,
      options,
      scope: failure.scope,
    });
    if (error) throw error;
  }
  return report;
}
