import { parseWardenPluginOptions, type ReviewFile, type ReviewPullRequest, type ReviewerSettings, type WardenPlugin } from '@sentry/warden-plugin-api';
import { Sentry, emitSkillMetrics, ensureLocalTracing } from '../../sentry.js';
import { FindingSchema, type EventContext, type Finding, type HunkFailure, type HunkTrace, type SkillReport, type SkippedFile } from '../../types/index.js';
import { generateSummary } from '../analyze.js';
import { SkillRunnerError } from '../errors.js';
import { buildFileReports } from '../report-files.js';
import { aggregateAuxiliaryUsage, aggregateAuxiliaryUsageAttribution, aggregateUsage, emptyUsage, mergeAuxiliaryUsage, mergeAuxiliaryUsageAttribution, resolveResponseModel } from '../usage.js';
import type { SkillRunnerOptions } from '../types.js';
import { preparePullRequest } from './pull-request.js';
import { createToolkit, withFindingIds, type ReviewerLedger } from './toolkit.js';

/** Options for running one plugin reviewer. Model and scan settings are the usual runner options. */
export interface ReviewerRunOptions extends SkillRunnerOptions {
  /** Raw `[plugins.<name>.options]`. Checked against the plugin's `options` schema. */
  pluginOptions?: unknown;
  /** Plugin package version, recorded on the trace for third-party plugins. */
  pluginVersion?: string;
  /** Shared settings handed to the reviewer as `warden.settings`. `verification` follows `verifyFindings`. */
  settings?: Omit<ReviewerSettings, 'verification'>;
  /** Trigger path filters already applied to `context`. `readFile` and `search` skip `ignorePaths`. */
  filters?: { paths?: string[]; ignorePaths?: string[] };
  /** Called for each `warden.log` line. */
  onLog?: (line: string) => void;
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
      if (!seen.has(hunk) && !pr.reviewedBefore(file, hunk)) uncovered++;
    }
  }
  return uncovered;
}

/**
 * Run a plugin reviewer on a pull request and return a skill report, so the
 * rest of Warden (comments, check runs, dedupe, incremental review) treats
 * it like a skill. Warden applies ignore rules and size limits before the
 * reviewer runs, and drops findings that point outside the reviewed files
 * after it returns. The caller applies trigger path filters to `context`.
 */
export async function runReviewer(
  plugin: WardenPlugin,
  context: EventContext,
  options: ReviewerRunOptions = {}
): Promise<SkillReport> {
  if (!plugin.review) {
    throw new SkillRunnerError(`Warden plugin "${plugin.name}" has no review function`, { code: 'skill_resolution_failed' });
  }
  const review = plugin.review.bind(plugin);
  const pluginOptions = parseWardenPluginOptions(plugin, options.pluginOptions);
  if (options.captureTraces) {
    ensureLocalTracing();
  }

  return Sentry.startSpan(
    {
      op: 'skill.run',
      name: `run ${plugin.name}`,
      attributes: {
        'gen_ai.agent.name': plugin.name,
        'warden.plugin.name': plugin.name,
        ...(options.pluginVersion ? { 'warden.plugin.version': options.pluginVersion } : {}),
        ...(options.triggerName ? { 'warden.trigger.name': options.triggerName } : {}),
        'warden.file.count': context.pullRequest?.files.length ?? 0,
      },
    },
    async (span) => {
      const startTime = Date.now();
      const runner: SkillRunnerOptions = { ...options, abortController: options.abortController ?? new AbortController() };
      const prepared = preparePullRequest(context, {
        ignore: options.ignore,
        scan: options.scan,
        chunking: options.chunking,
        skipHunks: options.skipHunks,
      });
      const { pr } = prepared;
      const settings: ReviewerSettings = { ...options.settings, verification: { enabled: options.verifyFindings !== false } };
      const ledger: ReviewerLedger = { agentUsage: [], auxiliaryUsage: [], skillReports: [], verifierRejections: [], responseModels: [] };
      const runtime = options.runtime ?? 'pi';

      if (pr.files.length === 0) {
        span.setAttribute('warden.finding.count', 0);
        return {
          skill: plugin.name,
          summary: 'No code changes to analyze',
          findings: [],
          usage: emptyUsage(),
          durationMs: Date.now() - startTime,
          model: options.model,
          runtime,
          ...(prepared.skippedFiles.length > 0 ? { skippedFiles: prepared.skippedFiles } : {}),
          plugin: { name: plugin.name, ...(options.pluginVersion ? { version: options.pluginVersion } : {}), droppedFindings: 0, uncoveredHunks: 0 },
        };
      }

      const warden = createToolkit({
        plugin,
        options: pluginOptions,
        context,
        origins: prepared.origins,
        skipHunks: options.skipHunks,
        filters: options.filters,
        settings,
        runner,
        ledger,
        onLog: options.onLog,
      });

      const result = await review(pr, warden);
      const findings = validateFindings(plugin, result?.findings);
      const { kept, dropped } = keepFindingsInFiles(findings, new Set(pr.files.map((file) => file.path)));
      if (dropped > 0) warden.log(`Warden dropped ${dropped} findings that point outside the changed files`);
      const uncoveredHunks = countUncovered(pr, result.covered);

      const inner = ledger.skillReports;
      const skippedFiles = mergeSkippedFiles(prepared.skippedFiles, inner.flatMap((report) => report.skippedFiles ?? []));
      const hunkFailures = inner.flatMap((report): HunkFailure[] => report.hunkFailures ?? []);
      const traces = inner.flatMap((report): HunkTrace[] => report.traces ?? []);
      const failedHunks = sum(inner.map((report) => report.failedHunks ?? 0));
      const failedExtractions = sum(inner.map((report) => report.failedExtractions ?? 0));
      const gateSkipped = sum(inner.map((report) => report.hunkGate?.skippedHunks ?? 0));
      const rejections = [...inner.flatMap((report) => report.verifierRejections ?? []), ...ledger.verifierRejections];
      let auxiliaryUsage = aggregateAuxiliaryUsage(ledger.auxiliaryUsage);
      let auxiliaryAttribution = aggregateAuxiliaryUsageAttribution(ledger.auxiliaryUsage);
      for (const report of inner) {
        auxiliaryUsage = mergeAuxiliaryUsage(auxiliaryUsage, report.auxiliaryUsage);
        auxiliaryAttribution = mergeAuxiliaryUsageAttribution(auxiliaryAttribution, report.auxiliaryUsageAttribution);
      }
      const models = [...ledger.responseModels, ...inner.flatMap((report) => (report.model ? [report.model] : []))];

      const report: SkillReport = {
        skill: plugin.name,
        summary: generateSummary(plugin.name, kept),
        findings: kept,
        usage: aggregateUsage([...ledger.agentUsage, ...inner.map((r) => r.usage ?? emptyUsage())]),
        durationMs: Date.now() - startTime,
        model: resolveResponseModel(models, options.model),
        runtime,
        files: buildFileReports(pr.files.map((file) => ({ filename: file.path })), kept),
        plugin: {
          name: plugin.name,
          ...(options.pluginVersion ? { version: options.pluginVersion } : {}),
          droppedFindings: dropped,
          uncoveredHunks,
        },
        ...(skippedFiles.length > 0 && { skippedFiles }),
        ...(gateSkipped > 0 && { hunkGate: { skippedHunks: gateSkipped, pushScoped: inner.some((r) => r.hunkGate?.pushScoped) } }),
        ...(failedHunks > 0 && { failedHunks }),
        ...(failedExtractions > 0 && { failedExtractions }),
        ...(hunkFailures.length > 0 && { hunkFailures }),
        ...(options.captureTraces && traces.length > 0 && { traces }),
        ...(auxiliaryUsage && { auxiliaryUsage }),
        ...(auxiliaryAttribution && { auxiliaryUsageAttribution: auxiliaryAttribution }),
        ...(rejections.length > 0 && {
          verifierRejections: {
            count: sum(rejections.map((r) => r.count)),
            reasons: rejections.flatMap((r) => r.reasons),
          },
        }),
      };
      span.setAttribute('warden.finding.count', kept.length);
      span.setAttribute('warden.plugin.dropped_findings', dropped);
      span.setAttribute('warden.plugin.uncovered_hunks', uncoveredHunks);
      emitSkillMetrics(report);
      return report;
    },
  );
}

function sum(values: number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function mergeSkippedFiles(outer: SkippedFile[], inner: SkippedFile[]): SkippedFile[] {
  const seen = new Set(outer.map((file) => `${file.filename}\0${file.reason}`));
  const merged = [...outer];
  for (const file of inner) {
    const key = `${file.filename}\0${file.reason}`;
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(file);
    }
  }
  return merged;
}
