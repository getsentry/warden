import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { config as dotenvConfig } from 'dotenv';
import { Sentry, flushSentry, setRepositoryScope, emitRunMetric, getTraceId, initSentry } from '../sentry.js';
import { emptyToUndefined, loadWardenConfigFile, resolveSkillConfigs } from '../config/loader.js';
import type { SkillDefinition, WardenConfig, Effort } from '../config/schema.js';
import { verifyAuth, type WardenAuthenticationError, type SkillRunnerOptions, type ChunkAnalysisResult } from '../sdk/runner.js';
import {
  findInvalidPiModelSelector as findInvalidPiModelSelectorTarget,
  invalidPiModelSelectorMessage,
  type InvalidPiModelSelector,
} from '../sdk/runtimes/model-selectors.js';
import { configureWardenOffline, isWardenOffline } from '../sdk/offline.js';
import { mapExtractionErrorCode } from '../sdk/errors.js';
import { aggregateAuxiliaryUsageAttribution, mergeAuxiliaryUsage } from '../sdk/usage.js';
import { resolveSkillAsync, SkillLoaderError } from '../skills/loader.js';
import { matchTrigger, filterContextByPaths, shouldFail, countFindingsAtOrAbove } from '../triggers/matcher.js';
import type { SkillReport, SeverityThreshold, ConfidenceThreshold, SkillError, Finding, UsageStats, AuxiliaryUsageMap, VerifierRejections } from '../types/index.js';
import { filterFindings } from '../types/index.js';
import { DEFAULT_CONCURRENCY, getAnthropicApiKey, getVersion } from '../utils/index.js';
import {
  buildServiceRunEnvelope,
  publishRunFailOpen,
  recallMemoryFailOpen,
  renderHistoricalMemory,
  resolveServiceOptions,
} from '../service/index.js';
import type { ResolvedServiceOptions } from '../service/index.js';
import { isRepoRelativePath, normalizePath, resolveConfigInput } from '../utils/path.js';
import { parseCliArgs, showVersion, classifyTargets, expandTargetFileReferences, type CLIOptions } from './args.js';
import { showHelp } from './help.js';
import { buildLocalEventContext, buildFileEventContext } from './context.js';
import { getRepoRoot, getHeadSha, refExists, getDefaultBranch } from './git.js';
import { renderTerminalReport, filterReports } from './terminal.js';
import {
  Reporter,
  detectOutputMode,
  parseVerbosity,
  runSkillTasks,
  runSkillTasksWithInk,
  pluralize,
  MODEL_DEFAULT_SENTINEL,
  writeJsonlContent,
  renderJsonlString,
  renderJsonlChunkLine,
  renderJsonlChunkRecords,
  renderJsonlSummaryLine,
  buildJsonlUsageBreakdown,
  auxiliaryUsageFromBreakdown,
  usageStatsHaveValue,
  initJsonlFile,
  appendJsonlLine,
  getRepoLogPath,
  generateRunId,
  type JsonlChunkRecord,
  type JsonlRunMetadata,
  type SkillTaskOptions,
} from './output/index.js';
import type { ReviewerTask } from './output/tasks.js';
import { pluginReviewerTask, pluginSkillIdentity } from '../plugins/loader.js';
import { cleanupArtifacts } from './log-cleanup.js';
import { UserAbortError } from './input.js';
import { runInit } from './commands/init.js';
import { runAdd } from './commands/add.js';
import { runSetupApp } from './commands/setup-app.js';
import { runSync } from './commands/sync.js';
import { runRuns } from './commands/runs.js';
import { runBuild, runImprove } from './commands/build.js';
import { runServiceCommand } from './commands/service.js';
import {
  generatedSkillDefinitionRootExists,
  resolveGeneratedSkillTarget,
} from '../skill-builder/definition.js';

/**
 * Global abort controller for graceful shutdown on SIGINT.
 * Used to cancel in-progress SDK queries.
 */
export const abortController = new AbortController();

/**
 * Track whether SIGINT was received so the main flow can
 * render partial results and exit with code 130.
 */
export const interrupted = { value: false };

/**
 * Fail-fast abort controller. Created once and shared across run modes.
 * Signals when the first finding is detected (if --fail-fast is active).
 */
let failFastController: AbortController | undefined;

/**
 * Load environment variables from .env files in the given directory.
 * Loads .env first, then .env.local for local overrides.
 */
function loadEnvFiles(dir: string): void {
  // Load .env first (base config)
  const envPath = join(dir, '.env');
  if (existsSync(envPath)) {
    dotenvConfig({ path: envPath, quiet: true });
  }

  // Load .env.local second (local overrides, typically gitignored)
  const envLocalPath = join(dir, '.env.local');
  if (existsSync(envLocalPath)) {
    dotenvConfig({ path: envLocalPath, override: true, quiet: true });
  }
}

function createReporter(options: CLIOptions): Reporter {
  const detected = detectOutputMode(options.color);
  const outputMode = options.log ? { ...detected, isTTY: false } : detected;
  const verbosity = parseVerbosity(options.quiet, options.verbose, options.debug);
  return new Reporter(outputMode, verbosity);
}

/** Resolve the directory Warden should treat as the invocation root. */
export function resolveInvocationCwd(baseCwd: string, cliCwd: string | undefined): string {
  return cliCwd ? resolve(baseCwd, cliCwd) : baseCwd;
}

function resolveConfigPath(options: CLIOptions, repoPath: string): string {
  return options.configPath ? resolveConfigInput(options.configPath) : resolve(repoPath, 'warden.toml');
}

function resolveLocalReviewBase(configDefaultBranch: string | undefined, repoPath: string): {
  defaultBranch: string;
  base: string;
} {
  const defaultBranch = configDefaultBranch ?? getDefaultBranch(repoPath);
  if (defaultBranch.includes('/')) {
    return { defaultBranch, base: defaultBranch };
  }

  const remoteTrackingRef = `origin/${defaultBranch}`;
  return {
    defaultBranch,
    base: refExists(remoteTrackingRef, repoPath) ? remoteTrackingRef : defaultBranch,
  };
}

/**
 * Emit a minimal JSONL log (summary-only, 0 findings) for early-exit paths.
 *
 * Behavior:
 * - `--json`: writes to stdout (the API contract for piping consumers).
 * - `--output <path>`: writes to that explicit path (CI artifacts).
 * - Default `.warden/logs/`: written only when `error` is set. Real
 *   failures (auth, config load, etc.) belong in the on-disk audit trail;
 *   pure no-ops (no files, no skills) would just clutter it.
 */
function emitEmptyRunLog(
  repoPath: string,
  options: CLIOptions,
  error?: SkillError,
): { runId: string; timestamp: Date; traceId?: string; headSha?: string } {
  const runId = generateRunId();
  const timestamp = new Date();
  const traceId = getTraceId();
  let headSha: string | undefined;
  try {
    headSha = getHeadSha(repoPath);
  } catch {
    // Not in a git repo or HEAD is unborn
  }
  const content = renderJsonlString([], 0, {
    runId,
    traceId,
    timestamp,
    headSha,
    error,
  });
  if (error) {
    const logPath = getRepoLogPath(repoPath, runId, timestamp);
    try {
      writeJsonlContent(logPath, content);
    } catch (err) {
      console.warn(`Warning: Failed to write run log: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (options.output) {
    try {
      writeJsonlContent(options.output, content);
    } catch (err) {
      console.warn(`Warning: Failed to write output file: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (options.json) {
    process.stdout.write(content);
  }
  return { runId, timestamp, traceId, headSha };
}

/**
 * In-flight JSONL log state for a run. Chunk records are streamed while
 * skills run, then rewritten from final reports after post-processing.
 * A path is dropped from `paths` if its initial write failed.
 */
export interface RunLog {
  paths: string[];
  primaryLogPath: string;
  primaryLogWritten: boolean;
  outputPath: string | undefined;
  startTime: number;
  baseRun: Omit<JsonlRunMetadata, 'durationMs'>;
  chunks: JsonlChunkRecord[];
}

function initializeRunLog(args: {
  repoPath: string;
  runId: string;
  timestamp: Date;
  traceId: string | undefined;
  headSha: string | undefined;
  model: string | undefined;
  outputPath: string | undefined;
  reporter: Reporter;
  startTime: number;
}): RunLog {
  const { repoPath, runId, timestamp, traceId, headSha, model, outputPath, reporter, startTime } = args;

  const baseRun: Omit<JsonlRunMetadata, 'durationMs'> = {
    timestamp: timestamp.toISOString(),
    cwd: process.cwd(),
    runId,
    traceId,
    model,
    headSha,
  };

  const primaryLogPath = getRepoLogPath(repoPath, runId, timestamp);
  let primaryLogWritten = false;
  try {
    initJsonlFile(primaryLogPath);
    primaryLogWritten = true;
  } catch (err) {
    reporter.warning(`Failed to write run log: ${err instanceof Error ? err.message : String(err)}`);
  }

  let resolvedOutputPath: string | undefined;
  if (outputPath) {
    try {
      initJsonlFile(outputPath);
      resolvedOutputPath = outputPath;
    } catch (err) {
      reporter.warning(`Failed to write output file: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const paths: string[] = [];
  const seenPaths = new Set<string>();
  const addPath = (path: string): void => {
    const key = resolve(process.cwd(), path);
    if (seenPaths.has(key)) return;
    seenPaths.add(key);
    paths.push(path);
  };
  if (primaryLogWritten) addPath(primaryLogPath);
  if (resolvedOutputPath) addPath(resolvedOutputPath);

  return { paths, primaryLogPath, primaryLogWritten, outputPath: resolvedOutputPath, startTime, baseRun, chunks: [] };
}

function appendChunkToRunLog(log: RunLog, skillName: string, chunk: ChunkAnalysisResult): void {
  if (log.paths.length === 0) return;
  const auxiliaryUsage = chunk.auxiliaryUsage?.reduce(
    (acc, entry) => mergeAuxiliaryUsage(acc, { [entry.agent]: entry.usage }),
    undefined as AuxiliaryUsageMap | undefined,
  );
  const auxiliaryUsageAttribution = aggregateAuxiliaryUsageAttribution(chunk.auxiliaryUsage ?? []);
  const error: SkillError | undefined = chunk.failed
    ? {
        code: chunk.failureCode ?? 'unknown',
        message: chunk.failureMessage ?? 'unknown error',
        timestamp: new Date().toISOString(),
      }
    : chunk.extractionFailed
      ? {
          code: mapExtractionErrorCode(chunk.extractionError),
          message: chunk.extractionError ?? 'unknown extraction error',
          timestamp: new Date().toISOString(),
        }
      : undefined;
  const record: JsonlChunkRecord = {
    schemaVersion: 1,
    run: { ...log.baseRun, durationMs: Date.now() - log.startTime },
    skill: skillName,
    model: chunk.model,
    chunk: {
      file: chunk.filename,
      index: chunk.index,
      total: chunk.total,
      lineRange: chunk.lineRange,
    },
    status: error ? 'error' : 'ok',
    findings: chunk.findings,
    usageBreakdown: buildJsonlUsageBreakdown(chunk.usage, auxiliaryUsage, {
      scan: { model: chunk.model },
      auxiliary: auxiliaryUsageAttribution,
    }),
    durationMs: chunk.durationMs,
    error,
    trace: chunk.trace,
  };
  let line: string;
  try {
    line = renderJsonlChunkLine(record);
  } catch {
    return;
  }
  log.chunks.push(record);
  for (const p of log.paths) {
    try { appendJsonlLine(p, line); } catch { /* best-effort */ }
  }
}

function buildReportChunkRecord(
  log: RunLog,
  report: SkillReport,
  runDurationMs: number,
  index = 1,
  total = 1,
  error?: SkillError,
  includeReportResults = true,
): JsonlChunkRecord {
  const reportError = report.error ?? error;
  return {
    schemaVersion: 1,
    run: { ...log.baseRun, durationMs: runDurationMs },
    skill: report.skill,
    model: report.model,
    chunk: {
      file: report.skippedFiles?.[0]?.filename ?? '',
      index,
      total,
      lineRange: '',
    },
    status: reportError ? 'error' : report.skippedFiles?.length ? 'skipped' : 'ok',
    findings: includeReportResults ? report.findings : [],
    usageBreakdown: includeReportResults
      ? buildJsonlUsageBreakdown(report.usage, report.auxiliaryUsage, {
        scan: { model: report.model, runtime: report.runtime },
        auxiliary: report.auxiliaryUsageAttribution,
      })
      : undefined,
    durationMs: includeReportResults ? (report.durationMs ?? runDurationMs) : 0,
    error: reportError,
    skippedFiles: report.skippedFiles,
    verifierRejections: includeReportResults ? report.verifierRejections : undefined,
  };
}

function buildRunErrorChunkRecord(
  log: RunLog,
  runDurationMs: number,
  error: SkillError,
): JsonlChunkRecord {
  return {
    schemaVersion: 1,
    run: { ...log.baseRun, durationMs: runDurationMs },
    skill: 'run',
    chunk: {
      file: '',
      index: 1,
      total: 1,
      lineRange: '',
    },
    status: 'error',
    findings: [],
    durationMs: runDurationMs,
    error,
  };
}

function hasReportRecord(log: RunLog, report: SkillReport): boolean {
  return log.chunks.some((chunk) => {
    if (chunk.skill !== report.skill) return false;
    if (report.error) {
      return chunk.error?.code === report.error.code && chunk.error.message === report.error.message;
    }
    if (report.skippedFiles?.length) {
      return (chunk.skippedFiles?.length ?? 0) > 0;
    }
    return true;
  });
}

function hasSkillChunkRecord(chunks: JsonlChunkRecord[], skill: string): boolean {
  return chunks.some((chunk) => chunk.skill === skill);
}

function shouldStreamReportRecord(log: RunLog, report: SkillReport): boolean {
  if (hasReportRecord(log, report)) return false;
  return Boolean(report.error || report.skippedFiles?.length || !hasSkillChunkRecord(log.chunks, report.skill));
}

/**
 * Append a report-level JSONL record when streaming has not already captured one.
 */
export function appendReportToRunLog(log: RunLog, report: SkillReport): void {
  if (!shouldStreamReportRecord(log, report)) return;
  const hasExistingSkillChunks = hasSkillChunkRecord(log.chunks, report.skill);
  const record = buildReportChunkRecord(
    log,
    report,
    Date.now() - log.startTime,
    undefined,
    undefined,
    undefined,
    !hasExistingSkillChunks,
  );
  let line: string;
  try {
    line = renderJsonlChunkLine(record);
  } catch {
    return;
  }
  log.chunks.push(record);
  for (const p of log.paths) {
    try { appendJsonlLine(p, line); } catch { /* best-effort */ }
  }
}

function subtractUsage(total: UsageStats | undefined, alreadyRecorded: UsageStats | undefined): UsageStats | undefined {
  if (!total) return undefined;
  const result: UsageStats = {
    inputTokens: Math.max(0, total.inputTokens - (alreadyRecorded?.inputTokens ?? 0)),
    outputTokens: Math.max(0, total.outputTokens - (alreadyRecorded?.outputTokens ?? 0)),
    costUSD: Math.max(0, total.costUSD - (alreadyRecorded?.costUSD ?? 0)),
  };
  if (total.cacheReadInputTokens !== undefined || alreadyRecorded?.cacheReadInputTokens !== undefined) {
    result.cacheReadInputTokens = Math.max(0, (total.cacheReadInputTokens ?? 0) - (alreadyRecorded?.cacheReadInputTokens ?? 0));
  }
  if (total.cacheCreationInputTokens !== undefined || alreadyRecorded?.cacheCreationInputTokens !== undefined) {
    result.cacheCreationInputTokens = Math.max(0, (total.cacheCreationInputTokens ?? 0) - (alreadyRecorded?.cacheCreationInputTokens ?? 0));
  }
  if (total.cacheCreation5mInputTokens !== undefined || alreadyRecorded?.cacheCreation5mInputTokens !== undefined) {
    result.cacheCreation5mInputTokens = Math.max(0, (total.cacheCreation5mInputTokens ?? 0) - (alreadyRecorded?.cacheCreation5mInputTokens ?? 0));
  }
  if (total.cacheCreation1hInputTokens !== undefined || alreadyRecorded?.cacheCreation1hInputTokens !== undefined) {
    result.cacheCreation1hInputTokens = Math.max(0, (total.cacheCreation1hInputTokens ?? 0) - (alreadyRecorded?.cacheCreation1hInputTokens ?? 0));
  }
  if (total.webSearchRequests !== undefined || alreadyRecorded?.webSearchRequests !== undefined) {
    result.webSearchRequests = Math.max(0, (total.webSearchRequests ?? 0) - (alreadyRecorded?.webSearchRequests ?? 0));
  }
  return usageStatsHaveValue(result) ? result : undefined;
}

function subtractAuxiliaryUsage(
  total: AuxiliaryUsageMap | undefined,
  alreadyRecorded: AuxiliaryUsageMap | undefined
): AuxiliaryUsageMap | undefined {
  if (!total) return undefined;

  const missing: AuxiliaryUsageMap = {};
  for (const [agent, usage] of Object.entries(total)) {
    const remainder = subtractUsage(usage, alreadyRecorded?.[agent]);
    if (remainder) {
      missing[agent] = remainder;
    }
  }

  return Object.keys(missing).length > 0 ? missing : undefined;
}

function lineRangeIncludes(lineRange: string, line: number): boolean {
  if (!lineRange) return false;
  const [startText, endText] = lineRange.split('-');
  const start = Number(startText);
  const end = endText ? Number(endText) : start;
  return Number.isFinite(start) && Number.isFinite(end) && line >= start && line <= end;
}

function findChunkForFinding(chunks: JsonlChunkRecord[], skill: string, finding: Finding): JsonlChunkRecord | undefined {
  const sameSkill = chunks.filter((chunk) => chunk.skill === skill && chunk.chunk.file);
  const location = finding.location;
  if (!location) return sameSkill[0];
  return sameSkill.find((chunk) =>
    chunk.chunk.file === location.path && lineRangeIncludes(chunk.chunk.lineRange, location.startLine)
  ) ?? sameSkill.find((chunk) => chunk.chunk.file === location.path) ?? sameSkill[0];
}

function buildUsageOnlyChunkRecord(
  log: RunLog,
  report: SkillReport,
  runDurationMs: number,
  auxiliaryUsage: AuxiliaryUsageMap | undefined,
  verifierRejections: VerifierRejections | undefined,
): JsonlChunkRecord {
  return {
    schemaVersion: 1,
    run: { ...log.baseRun, durationMs: runDurationMs },
    skill: report.skill,
    model: report.model,
    chunk: {
      file: '',
      index: 1,
      total: 1,
      lineRange: 'post-processing',
    },
    status: 'ok',
    findings: [],
    durationMs: 0,
    usageBreakdown: buildJsonlUsageBreakdown(undefined, auxiliaryUsage, {
      auxiliary: report.auxiliaryUsageAttribution,
    }),
    verifierRejections,
  };
}

/**
 * Build finalized chunk records from streamed chunks and final reports.
 */
export function buildFinalChunkRecords(
  log: RunLog,
  reports: SkillReport[],
  totalDurationMs: number,
  error?: SkillError,
): JsonlChunkRecord[] {
  const finalRun: JsonlRunMetadata = { ...log.baseRun, durationMs: totalDurationMs };
  if (log.chunks.length === 0) {
    if (reports.length === 0 && error) {
      return [buildRunErrorChunkRecord(log, totalDurationMs, error)];
    }
    return reports.map((report) => buildReportChunkRecord(log, report, totalDurationMs, undefined, undefined, error));
  }

  const findingsByChunk = new Map<JsonlChunkRecord, Finding[]>();
  for (const report of reports) {
    for (const finding of report.findings) {
      const chunk = findChunkForFinding(log.chunks, report.skill, finding);
      if (!chunk) continue;
      const findings = findingsByChunk.get(chunk) ?? [];
      findings.push(finding);
      findingsByChunk.set(chunk, findings);
    }
  }

  const chunkRecords = log.chunks.map((chunk) => ({
    ...chunk,
    run: { ...finalRun },
    findings: findingsByChunk.get(chunk) ?? [],
    usageBreakdown: chunk.usageBreakdown,
  }));

  const finalLog = { ...log, chunks: chunkRecords };
  const missingReports = reports.filter((report) => shouldStreamReportRecord(finalLog, report));
  const postProcessingUsageRecords = reports.flatMap((report) => {
    const skillChunkRecords = chunkRecords.filter((chunk) => chunk.skill === report.skill);
    if (skillChunkRecords.length === 0) return [];

    const recordedAuxiliaryUsage = skillChunkRecords.reduce<AuxiliaryUsageMap | undefined>(
      (acc, chunk) => mergeAuxiliaryUsage(acc, auxiliaryUsageFromBreakdown(chunk.usageBreakdown)),
      undefined,
    );
    const missingAuxiliaryUsage = subtractAuxiliaryUsage(report.auxiliaryUsage, recordedAuxiliaryUsage);
    return missingAuxiliaryUsage || report.verifierRejections
      ? [buildUsageOnlyChunkRecord(log, report, totalDurationMs, missingAuxiliaryUsage, report.verifierRejections)]
      : [];
  });
  return [
    ...chunkRecords,
    ...postProcessingUsageRecords,
    ...missingReports.map((report) => {
      const hasExistingSkillChunks = hasSkillChunkRecord(chunkRecords, report.skill);
      return buildReportChunkRecord(log, report, totalDurationMs, undefined, undefined, error, !hasExistingSkillChunks);
    }),
  ];
}

/**
 * Render the finalized JSONL content for a run log.
 */
export function renderFinalRunLogContent(
  log: RunLog,
  reports: SkillReport[],
  totalDurationMs: number,
  error?: SkillError,
): string {
  const records = buildFinalChunkRecords(log, reports, totalDurationMs, error);
  const run: JsonlRunMetadata = { ...log.baseRun, durationMs: totalDurationMs };
  return renderJsonlChunkRecords(records) + renderJsonlSummaryLine(reports, run, error);
}

/**
 * Rewrite the run log with final records. Returns the set of paths that
 * accepted the write, so the caller can decide whether to claim
 * "wrote JSONL output to X" (only true when the final log actually landed).
 */
function finalizeRunLog(
  log: RunLog,
  reports: SkillReport[],
  totalDurationMs: number,
  error?: SkillError
): Set<string> {
  const wrote = new Set<string>();
  if (log.paths.length === 0) return wrote;
  let content: string;
  try {
    content = renderFinalRunLogContent(log, reports, totalDurationMs, error);
  } catch {
    return wrote;
  }
  for (const p of log.paths) {
    const targetPath = resolve(process.cwd(), p);
    const tempPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
    const tempDonePath = `${tempPath}.done`;
    try {
      writeJsonlContent(tempPath, content);
      writeFileSync(tempDonePath, '');
      renameSync(tempPath, targetPath);
      renameSync(tempDonePath, `${targetPath}.done`);
      wrote.add(p);
    } catch {
      try { unlinkSync(tempPath); } catch { /* ignore */ }
      try { unlinkSync(tempDonePath); } catch { /* ignore */ }
      // best-effort
    }
  }
  return wrote;
}

interface SkillToRun {
  skill: string;
  remote?: string;
  /** Set when `skill` names a `[plugins.<name>]` section. */
  reviewer?: ReviewerTask;
  filters: { paths?: string[]; ignorePaths?: string[] };
  model?: string;
  maxTurns?: number;
  effort?: SkillRunnerOptions['effort'];
  maxOutputTokens?: number;
  turnTimeoutMs?: number;
  runtime?: SkillRunnerOptions['runtime'];
  auxiliaryModel?: string;
  auxiliaryEffort?: SkillRunnerOptions['auxiliaryEffort'];
  synthesisModel?: string;
  auxiliaryMaxRetries?: number;
  verifyFindings?: boolean;
}

export interface RunSkillSpec {
  name: string;
  displayName?: string;
  triggerName?: string;
  skill: string;
  remote?: string;
  failOn?: SeverityThreshold;
  minConfidence?: ConfidenceThreshold;
  context: Awaited<ReturnType<typeof buildLocalEventContext>>;
  runnerOptions: SkillRunnerOptions;
  /** Set for a plugin reviewer, which runs in place of a skill. */
  reviewer?: ReviewerTask;
}

interface ProcessedResults {
  reports: SkillReport[];
  filteredReports: SkillReport[];
  hasFailure: boolean;
  failureReasons: string[];
}

type SkillRunnerOptionOverrides = Pick<
  SkillRunnerOptions,
  | 'model'
  | 'maxTurns'
  | 'effort'
  | 'maxOutputTokens'
  | 'turnTimeoutMs'
  | 'runtime'
  | 'auxiliaryModel'
  | 'auxiliaryEffort'
  | 'synthesisModel'
  | 'auxiliaryMaxRetries'
  | 'verifyFindings'
>;

const BUILTIN_SKILL_SOURCE = 'built-in (@sentry/warden)';

function isBuiltinSkillRoot(rootDir: string, repoPath?: string): boolean {
  const normalizedRoot = normalizePath(rootDir);
  if (
    normalizedRoot.includes('/node_modules/@sentry/warden/src/builtin-skills/')
    || normalizedRoot.includes('/node_modules/@sentry/warden/dist/builtin-skills/')
  ) {
    return true;
  }

  if (!repoPath) {
    return false;
  }

  const relativeRoot = normalizePath(relative(repoPath, rootDir));
  return (
    relativeRoot === 'src/builtin-skills'
    || relativeRoot.startsWith('src/builtin-skills/')
    || relativeRoot === 'packages/warden/src/builtin-skills'
    || relativeRoot.startsWith('packages/warden/src/builtin-skills/')
    || relativeRoot === 'dist/builtin-skills'
    || relativeRoot.startsWith('dist/builtin-skills/')
    || relativeRoot === 'packages/warden/dist/builtin-skills'
    || relativeRoot.startsWith('packages/warden/dist/builtin-skills/')
  );
}

/** Format a skill source path for the CLI run header. */
export function formatSkillSource(
  skill: Pick<SkillDefinition, 'rootDir'>,
  repoPath?: string
): string | undefined {
  if (!skill.rootDir) {
    return undefined;
  }

  if (isBuiltinSkillRoot(skill.rootDir, repoPath)) {
    return BUILTIN_SKILL_SOURCE;
  }

  if (!repoPath) {
    return skill.rootDir;
  }

  const relativeRoot = normalizePath(relative(repoPath, skill.rootDir));
  return isRepoRelativePath(relativeRoot) ? relativeRoot : skill.rootDir;
}

/** Apply per-skill runner overrides on top of the shared execution defaults. */
export function mergeSkillRunnerOptions(
  base: SkillRunnerOptions,
  overrides: SkillRunnerOptionOverrides
): SkillRunnerOptions {
  const merged = { ...base };

  if (overrides.model !== undefined) merged.model = overrides.model;
  if (overrides.maxTurns !== undefined) merged.maxTurns = overrides.maxTurns;
  if (overrides.effort !== undefined) merged.effort = overrides.effort;
  if (overrides.maxOutputTokens !== undefined) merged.maxOutputTokens = overrides.maxOutputTokens;
  if (overrides.turnTimeoutMs !== undefined) merged.turnTimeoutMs = overrides.turnTimeoutMs;
  if (overrides.runtime !== undefined) merged.runtime = overrides.runtime;
  if (overrides.auxiliaryModel !== undefined) merged.auxiliaryModel = overrides.auxiliaryModel;
  if (overrides.auxiliaryEffort !== undefined) merged.auxiliaryEffort = overrides.auxiliaryEffort;
  if (overrides.synthesisModel !== undefined) merged.synthesisModel = overrides.synthesisModel;
  if (overrides.auxiliaryMaxRetries !== undefined) {
    merged.auxiliaryMaxRetries = overrides.auxiliaryMaxRetries;
  }
  if (overrides.verifyFindings !== undefined) merged.verifyFindings = overrides.verifyFindings;

  return merged;
}

function needsClaudeAuth(items: { runtime?: SkillRunnerOptions['runtime'] }[]): boolean {
  return items.some((item) => (item.runtime ?? 'pi') === 'claude');
}

function findRepoPath(cwd: string): string | undefined {
  try {
    return getRepoRoot(cwd);
  } catch {
    return undefined;
  }
}

function loadOptionalConfig(options: CLIOptions, repoPath?: string): WardenConfig | null {
  const configPath = options.configPath
    ? resolveConfigInput(options.configPath)
    : repoPath
      ? resolve(repoPath, 'warden.toml')
      : null;

  const config = configPath && existsSync(configPath)
    ? loadWardenConfigFile(configPath)
    : null;
  applyWardenOfflinePolicy(options, config);
  return config;
}

/** Apply durable config and CLI offline intent for Warden network access. */
function applyWardenOfflinePolicy(
  options: Pick<CLIOptions, 'offline'>,
  config: WardenConfig | null | undefined,
): void {
  configureWardenOffline(Boolean(options.offline || config?.defaults?.offline));
}

/**
 * Find the first Pi runner option using a model ID that is not provider/model.
 */
export function findInvalidPiModelSelector(
  specs: Pick<RunSkillSpec, 'name' | 'runnerOptions'>[]
): InvalidPiModelSelector | undefined {
  return findInvalidPiModelSelectorTarget(
    specs.map((spec) => ({
      name: spec.name,
      ...spec.runnerOptions,
    }))
  );
}

function reportInvalidPiModelSelector(reporter: Reporter, invalid: InvalidPiModelSelector): void {
  reporter.error(invalidPiModelSelectorMessage(invalid));
  reporter.tip('Set a Pi model selector such as anthropic/claude-sonnet-4-6.');
}

function emitInvalidPiModelSelectorRunLog(
  repoPath: string,
  options: CLIOptions,
  invalid: InvalidPiModelSelector
): { run: ReturnType<typeof emitEmptyRunLog>; error: SkillError } {
  const error: SkillError = {
    code: 'invalid_model_selector',
    message: invalidPiModelSelectorMessage(invalid),
    timestamp: new Date().toISOString(),
  };
  return { run: emitEmptyRunLog(repoPath, options, error), error };
}

function verifyClaudeAuthForRun(args: {
  apiKey?: string;
  pathToClaudeCodeExecutable?: string;
  reporter: Reporter;
  repoPath: string;
  options: CLIOptions;
}): { run: ReturnType<typeof emitEmptyRunLog>; error: SkillError } | undefined {
  const { apiKey, pathToClaudeCodeExecutable, reporter, repoPath, options } = args;
  if (!apiKey) {
    reporter.debug('No API key found. Using Claude Code local auth.');
  }

  try {
    verifyAuth({ apiKey, pathToClaudeCodeExecutable });
    return undefined;
  } catch (error: unknown) {
    const message = (error as WardenAuthenticationError).message;
    reporter.error(message);
    const skillError: SkillError = {
      code: 'auth_failed',
      message,
      timestamp: new Date().toISOString(),
    };
    return { run: emitEmptyRunLog(repoPath, options, skillError), error: skillError };
  }
}

function renderSkillRunHeader(args: {
  reporter: Reporter;
  skill: SkillDefinition;
  repoPath?: string;
  runtimeName: string;
  model?: string;
}): void {
  const { reporter, skill, repoPath, runtimeName, model } = args;
  const source = formatSkillSource(skill, repoPath);

  reporter.blank();
  reporter.text(`  Skill    ${skill.name}`);
  if (source) {
    reporter.text(`  Source   ${source}`);
  }
  reporter.text(`  Model    ${model ?? 'default'} [${runtimeName}]`);
  reporter.blank();
}

async function createDirectSkillTask(args: {
  spec: RunSkillSpec;
  repoPath?: string;
  options: CLIOptions;
  reporter: Reporter;
  renderHeader?: boolean;
}): Promise<SkillTaskOptions> {
  const { spec, repoPath, options, reporter, renderHeader } = args;
  if (spec.reviewer) {
    // Load now so a bad plugin or option fails before any review starts.
    await spec.reviewer.load();
    return {
      name: spec.name,
      displayName: spec.displayName,
      triggerName: spec.triggerName,
      failOn: spec.failOn,
      minConfidence: spec.minConfidence,
      resolveSkill: async () => pluginSkillIdentity(spec.skill),
      context: spec.context,
      runnerOptions: spec.runnerOptions,
      reviewer: spec.reviewer,
    };
  }
  let skill: SkillDefinition;
  try {
    skill = await resolveSkillAsync(spec.skill, repoPath, {
      remote: spec.remote,
      offline: isWardenOffline(),
    });
  } catch (error) {
    if (
      error instanceof SkillLoaderError &&
      repoPath &&
      generatedSkillDefinitionRootExists(resolveGeneratedSkillTarget(repoPath, spec.skill).rootDir)
    ) {
      throw new Error(
        `Generated skill ${spec.skill} is missing generated artifacts. Run "warden build ${spec.skill}" first.`,
      );
    }
    throw error;
  }
  if (renderHeader && !options.json) {
    renderSkillRunHeader({
      reporter,
      skill,
      repoPath,
      runtimeName: spec.runnerOptions.runtime ?? 'pi',
      model: spec.runnerOptions.model,
    });
  }
  return {
    name: spec.name,
    displayName: spec.displayName,
    triggerName: spec.triggerName,
    failOn: spec.failOn,
    minConfidence: spec.minConfidence,
    resolveSkill: async () => skill,
    context: spec.context,
    runnerOptions: spec.runnerOptions,
  };
}
/** Expand configured skills into runnable direct tasks. */
export async function createSkillTasks(args: {
  specs: RunSkillSpec[];
  repoPath?: string;
  options: CLIOptions;
  parallel: number;
  reporter: Reporter;
}): Promise<SkillTaskOptions[]> {
  const tasks: SkillTaskOptions[] = [];
  const singleDirectSkill = args.specs.length === 1;
  for (const spec of args.specs) {
    tasks.push(await createDirectSkillTask({
      spec,
      repoPath: args.repoPath,
      options: args.options,
      reporter: args.reporter,
      renderHeader: singleDirectSkill,
    }));
  }
  return tasks;
}

/** Resolve the default analysis model from config, CLI overrides, or environment. */
export function resolveCliDefaultModel(
  config: Pick<WardenConfig, 'defaults'> | null | undefined,
  cliModel?: string
): string | undefined {
  return (
    emptyToUndefined(config?.defaults?.agent?.model) ??
    emptyToUndefined(config?.defaults?.model) ??
    emptyToUndefined(cliModel) ??
    emptyToUndefined(process.env['WARDEN_MODEL'])
  );
}

/** Resolve the default auxiliary model used for helper and repair passes. */
export function resolveCliDefaultAuxiliaryModel(
  config: Pick<WardenConfig, 'defaults'> | null | undefined
): string | undefined {
  return emptyToUndefined(config?.defaults?.auxiliary?.model);
}

/** Resolve the default synthesis model, falling back to the auxiliary lane when unset. */
export function resolveCliDefaultSynthesisModel(
  config: Pick<WardenConfig, 'defaults'> | null | undefined
): string | undefined {
  return (
    emptyToUndefined(config?.defaults?.synthesis?.model) ??
    resolveCliDefaultAuxiliaryModel(config)
  );
}

function resolveClaudeCodeExecutablePath(): string | undefined {
  return emptyToUndefined(process.env['CLAUDE_CODE_PATH']);
}

/** Resolve the model label recorded in JSONL output, including the default sentinel. */
export function resolveCliLogModel(
  config: Pick<WardenConfig, 'defaults'> | null | undefined,
  cliModel?: string
): string {
  return resolveCliDefaultModel(config, cliModel) ?? MODEL_DEFAULT_SENTINEL;
}

/** Resolve run-scoped effort, with the CLI flag overriding config. */
export function resolveCliEffort(
  config: Pick<WardenConfig, 'defaults'> | null | undefined,
  cliEffort?: Effort
): Effort | undefined {
  return cliEffort ?? config?.defaults?.agent?.effort;
}

/**
 * Process skill task results into reports and check for failures.
 * Exported for testing; callers inside main.ts use it directly.
 */
export function processTaskResults(
  results: Awaited<ReturnType<typeof runSkillTasks>>,
  reportOn: CLIOptions['reportOn'],
  minConfidence?: ConfidenceThreshold
): ProcessedResults {
  const reports: SkillReport[] = [];
  let hasFailure = false;
  const failureReasons: string[] = [];

  for (const result of results) {
    if (!result.report) continue;
    reports.push(result.report);

    // Skill-level errors always fail the run, independent of failOn thresholds.
    if (result.report.error) {
      hasFailure = true;
      failureReasons.push(`${result.name}: ${result.report.error.code}: ${result.report.error.message}`);
      continue;
    }

    // Apply confidence filtering before failOn evaluation so low-confidence findings
    // don't cause exit code 1. Per-result minConfidence (from trigger config) takes
    // precedence over the global default.
    const effectiveConfidence = result.minConfidence ?? minConfidence;
    const reportForFail = { ...result.report, findings: filterFindings(result.report.findings, undefined, effectiveConfidence) };
    if (result.failOn && shouldFail(reportForFail, result.failOn)) {
      hasFailure = true;
      const count = countFindingsAtOrAbove(reportForFail, result.failOn);
      failureReasons.push(`${result.name}: ${count} ${result.failOn}+ severity ${pluralize(count, 'issue')}`);
    }
  }

  const filteredReports = filterReports(reports, reportOn, minConfidence);
  return { reports, filteredReports, hasFailure, failureReasons };
}

async function outputResultsAndHandleFixes(
  processed: ProcessedResults,
  options: CLIOptions,
  reporter: Reporter,
  runLog: RunLog,
  totalDuration: number,
  failFastAborted?: boolean,
): Promise<number> {
  const { reports, filteredReports, hasFailure, failureReasons } = processed;

  const traceId = runLog.baseRun.traceId;

  const finalizedPaths = finalizeRunLog(runLog, reports, totalDuration);

  // Only claim --output succeeded if finalization actually landed there.
  if (runLog.outputPath) {
    if (finalizedPaths.has(runLog.outputPath)) {
      reporter.success(`Wrote JSONL output to ${runLog.outputPath}`);
    } else {
      reporter.warning(`Failed to write output file: ${runLog.outputPath}`);
    }
  }

  reporter.blank();
  if (options.json) {
    // Prefer reading the on-disk log (per-skill durationMs is a snapshot).
    // Only read it back if finalization actually landed there;
    // a half-written file should fall through to the in-memory render.
    // The fallback renders the same finalized JSONL shape in memory.
    let jsonlContent: string | undefined;
    if (finalizedPaths.has(runLog.primaryLogPath)) {
      try { jsonlContent = readFileSync(runLog.primaryLogPath, 'utf-8'); } catch { /* fall through */ }
    }
    if (!jsonlContent) {
      try {
        jsonlContent = renderFinalRunLogContent(runLog, reports, totalDuration);
      } catch (err) {
        reporter.error(`Failed to render JSONL output: ${err instanceof Error ? err.message : String(err)}`);
        return 1;
      }
    }
    process.stdout.write(jsonlContent);
  } else {
    console.log(renderTerminalReport(filteredReports, reporter.mode, { verbosity: reporter.verbosity }));
  }

  // Show interrupted / fail-fast banner before summary
  if (failFastAborted) {
    reporter.blank();
    reporter.warning('Stopped after first finding (--fail-fast)');
  } else if (interrupted.value) {
    reporter.blank();
    reporter.warning('Interrupted \u2014 showing partial results');
  }

  // Show summary (uses filtered reports for display)
  reporter.blank();
  reporter.renderSummary(filteredReports, totalDuration, { traceId });

  // Show log file path after summary (only if write succeeded)
  if (!options.json && runLog.primaryLogWritten) {
    reporter.dim(`Log: ${runLog.primaryLogPath}`);
  }

  // Interrupted takes precedence for exit code
  if (interrupted.value) {
    return 130;
  }

  // Determine exit code (based on original reports, not filtered)
  if (hasFailure) {
    reporter.blank();
    reporter.error(`Failing due to: ${failureReasons.join(', ')}`);
    return 1;
  }

  return 0;
}

function resolveCliService(
  options: CLIOptions,
  config: WardenConfig | null,
  reporter: Reporter,
): ResolvedServiceOptions | undefined {
  return resolveServiceOptions({
    explicit: {
      url: options.serviceUrl,
      data: options.serviceData,
      memory: options.serviceMemory,
      timeoutMs: options.serviceTimeoutMs,
      disabled: options.noService,
    },
    config: config?.service,
    onWarning: (message) => reporter.warning(message),
  });
}

/** Convert the finalized CLI exit status into its service run outcome. */
export function cliRunOutcome(exitCode: number): 'cancelled' | 'success' | 'failure' {
  if (exitCode === 130) return 'cancelled';
  if (exitCode === 0) return 'success';
  return 'failure';
}

async function publishCliRun(args: {
  service: ResolvedServiceOptions | undefined;
  context: Awaited<ReturnType<typeof buildLocalEventContext>>;
  processed: ProcessedResults;
  runLog: RunLog;
  totalDuration: number;
  exitCode: number;
  reporter: Reporter;
  recalledMemories?: readonly { id: string; version: number }[];
  memoryRecallId?: string;
}): Promise<void> {
  if (!args.service) return;
  const service = args.service;
  const repository = args.context.repository;
  await publishRunFailOpen(service, {
    clientRunId: args.runLog.baseRun.runId,
    build: () => buildServiceRunEnvelope({
      service,
      clientRunId: args.runLog.baseRun.runId,
      source: 'cli',
      wardenVersion: getVersion(),
      startedAt: new Date(args.runLog.baseRun.timestamp),
      completedAt: new Date(new Date(args.runLog.baseRun.timestamp).getTime() + args.totalDuration),
      outcome: cliRunOutcome(args.exitCode),
      repository: {
        provider: 'local',
        owner: repository.owner,
        name: repository.name,
        fullName: repository.fullName,
      },
      reports: args.processed.reports.map((report, index) => ({
        executionId: `${index + 1}:${report.skill}`,
        report,
      })),
      ...(args.recalledMemories?.length ? { recalledMemories: [...args.recalledMemories] } : {}),
      ...(args.memoryRecallId ? { memoryRecallId: args.memoryRecallId } : {}),
      ...(args.runLog.baseRun.traceId ? { traceId: args.runLog.baseRun.traceId } : {}),
      ...(args.runLog.baseRun.headSha ? { headSha: args.runLog.baseRun.headSha } : {}),
      event: args.context.eventType,
    }),
  }, (message) => args.reporter.warning(message));
}

async function publishCliEarlyFailure(args: {
  service: ResolvedServiceOptions | undefined;
  context: Awaited<ReturnType<typeof buildLocalEventContext>>;
  run: ReturnType<typeof emitEmptyRunLog>;
  error: SkillError;
  skills: readonly { skill: string; model?: string; runtime?: string }[];
  reporter: Reporter;
}): Promise<void> {
  if (!args.service) return;
  const service = args.service;
  const completedAt = new Date();
  const repository = args.context.repository;
  await publishRunFailOpen(service, {
    clientRunId: args.run.runId,
    build: () => buildServiceRunEnvelope({
      service: { ...service, data: 'metrics', memory: false },
      clientRunId: args.run.runId,
      source: 'cli',
      wardenVersion: getVersion(),
      startedAt: args.run.timestamp,
      completedAt,
      outcome: 'failure',
      repository: {
        provider: 'local',
        owner: repository.owner,
        name: repository.name,
        fullName: repository.fullName,
      },
      reports: args.skills.map((skill, index) => ({
        executionId: `${index + 1}:${skill.skill}`,
        report: {
          skill: skill.skill,
          summary: 'Skill did not start',
          findings: [],
          ...(skill.model ? { model: skill.model } : {}),
          ...(skill.runtime ? { runtime: skill.runtime } : {}),
          durationMs: Math.max(0, completedAt.getTime() - args.run.timestamp.getTime()),
          error: args.error,
        },
      })),
      ...(args.run.traceId ? { traceId: args.run.traceId } : {}),
      ...(args.run.headSha ? { headSha: args.run.headSha } : {}),
      event: args.context.eventType,
    }),
  }, (message) => args.reporter.warning(message));
}

async function publishCliEmptyRun(args: {
  service: ResolvedServiceOptions | undefined;
  context: Awaited<ReturnType<typeof buildLocalEventContext>>;
  run: ReturnType<typeof emitEmptyRunLog>;
  reporter: Reporter;
}): Promise<void> {
  if (!args.service) return;
  const service = args.service;
  const repository = args.context.repository;
  await publishRunFailOpen(service, {
    clientRunId: args.run.runId,
    build: () => buildServiceRunEnvelope({
      service,
      clientRunId: args.run.runId,
      source: 'cli',
      wardenVersion: getVersion(),
      startedAt: args.run.timestamp,
      completedAt: new Date(),
      outcome: 'skipped',
      repository: {
        provider: 'local',
        owner: repository.owner,
        name: repository.name,
        fullName: repository.fullName,
      },
      reports: [],
      ...(args.run.traceId ? { traceId: args.run.traceId } : {}),
      ...(args.run.headSha ? { headSha: args.run.headSha } : {}),
      event: args.context.eventType,
    }),
  }, (message) => args.reporter.warning(message));
}

async function recallCliMemory(args: {
  service: ResolvedServiceOptions | undefined;
  context: Awaited<ReturnType<typeof buildLocalEventContext>>;
  skills: readonly string[];
}) {
  if (!args.service?.memory) return undefined;
  const paths = args.context.pullRequest?.files.map((file) => file.filename) ?? [];
  return recallMemoryFailOpen(args.service, {
    protocolVersion: 1,
    clientRecallId: generateRunId(),
    repository: {
      provider: 'local',
      owner: args.context.repository.owner,
      name: args.context.repository.name,
      fullName: args.context.repository.fullName,
    },
    skills: [...args.skills],
    languages: [...new Set(paths.map((path) => extname(path).slice(1)).filter(Boolean))],
    paths,
  });
}

/** Run one or more skills against an already constructed review context. */
export async function runSkills(
  context: Awaited<ReturnType<typeof buildLocalEventContext>>,
  options: CLIOptions,
  reporter: Reporter
): Promise<number> {
  const cwd = process.cwd();
  const startTime = Date.now();

  // Claude runtime can fall back to local Claude Code auth.
  const apiKey = getAnthropicApiKey();

  const repoPath = findRepoPath(cwd);
  const config = loadOptionalConfig(options, repoPath);
  const service = resolveCliService(options, config, reporter);
  const defaultModel = resolveCliDefaultModel(config, options.model);
  const defaultAuxiliaryModel = resolveCliDefaultAuxiliaryModel(config);
  const defaultSynthesisModel = resolveCliDefaultSynthesisModel(config);
  const defaultEffort = resolveCliEffort(config, options.effort);
  const defaultRuntime = options.runtime ?? config?.defaults?.runtime ?? 'pi';
  const pathToClaudeCodeExecutable = resolveClaudeCodeExecutablePath();

  // Determine which triggers/skills to run
  let skillsToRun: SkillToRun[];
  if (options.skill) {
    // Explicit skill specified via CLI — check config for remote/filters if available
    const match = config
      ? resolveSkillConfigs(config, options.model).find((t) => t.skill === options.skill)
      : undefined;
    // Fall back to global defaults when the skill isn't in the config
    const defaultIgnorePaths = config?.defaults?.ignorePaths;
    const fallbackFilters = defaultIgnorePaths?.length
      ? { ignorePaths: defaultIgnorePaths }
      : {};
    skillsToRun = [{
      skill: options.skill,
      remote: match?.remote,
      ...(match?.plugin && {
        reviewer: pluginReviewerTask({ ...match, plugin: match.plugin }, { repoPath: repoPath ?? cwd, useProjectModules: true }),
      }),
      filters: match?.filters ?? fallbackFilters,
      model: match?.model ?? defaultModel,
      maxTurns: match?.maxTurns ?? config?.defaults?.agent?.maxTurns ?? config?.defaults?.maxTurns,
      effort: options.effort ?? match?.effort ?? defaultEffort,
      maxOutputTokens: match?.maxOutputTokens ?? config?.defaults?.agent?.maxOutputTokens,
      turnTimeoutMs: match?.turnTimeoutMs ?? config?.defaults?.agent?.turnTimeoutMs,
      runtime: options.runtime ?? match?.runtime ?? config?.defaults?.runtime ?? 'pi',
      auxiliaryModel: match?.auxiliaryModel ?? defaultAuxiliaryModel,
      auxiliaryEffort: match?.auxiliaryEffort ?? config?.defaults?.auxiliary?.effort,
      synthesisModel: match?.synthesisModel ?? defaultSynthesisModel,
      auxiliaryMaxRetries:
        match?.auxiliaryMaxRetries ??
        config?.defaults?.auxiliary?.maxRetries ??
        config?.defaults?.auxiliaryMaxRetries,
      verifyFindings: match?.verifyFindings ?? (config?.defaults?.verification?.enabled !== false),
    }];
  } else if (config) {
    // Get skills from matched triggers, preserving remote property and filters
    const resolvedTriggers = resolveSkillConfigs(config, options.model);
    const matchedTriggers = resolvedTriggers.filter((t) => matchTrigger(t, context, 'local'));
    // Dedupe by skill name but keep first occurrence (with its remote property and filters)
    const seen = new Set<string>();
    skillsToRun = matchedTriggers
      .filter((t) => {
        if (seen.has(t.skill)) return false;
        seen.add(t.skill);
        return true;
      })
      .map((t) => ({
        skill: t.skill,
        remote: t.remote,
        ...(t.plugin && {
          reviewer: pluginReviewerTask({ ...t, plugin: t.plugin }, { repoPath: repoPath ?? cwd, useProjectModules: true }),
        }),
        filters: t.filters,
        model: t.model,
        maxTurns: t.maxTurns,
        runtime: options.runtime ?? t.runtime,
        effort: options.effort ?? t.effort,
        maxOutputTokens: t.maxOutputTokens,
        turnTimeoutMs: t.turnTimeoutMs,
        auxiliaryModel: t.auxiliaryModel,
        auxiliaryEffort: t.auxiliaryEffort,
        synthesisModel: t.synthesisModel,
        auxiliaryMaxRetries: t.auxiliaryMaxRetries,
        verifyFindings: t.verifyFindings,
      }));
  } else {
    skillsToRun = [];
  }

  // Set global telemetry context and emit run metric
  setRepositoryScope(context.repository.fullName);
  emitRunMetric();

  // Handle case where no skills to run
  if (skillsToRun.length === 0) {
    const run = emitEmptyRunLog(repoPath ?? cwd, options);
    await publishCliEmptyRun({ service, context, run, reporter });
    if (!options.json) {
      reporter.warning('No triggers matched for the changed files');
      reporter.tip('Specify a skill explicitly: warden <target> --skill <name>');
    }
    return 0;
  }

  const authFailure = needsClaudeAuth(skillsToRun)
    ? verifyClaudeAuthForRun({
      apiKey,
      pathToClaudeCodeExecutable,
      reporter,
      repoPath: repoPath ?? cwd,
      options,
    })
    : undefined;
  if (authFailure) {
    await publishCliEarlyFailure({
      service,
      context,
      ...authFailure,
      skills: skillsToRun,
      reporter,
    });
    return 1;
  }

  const recall = await recallCliMemory({
    service,
    context,
    skills: skillsToRun.map((skill) => skill.skill),
  });
  const recalledMemories = recall?.memories ?? [];

  // Build skill tasks
  // Model precedence: defaults.agent.model > defaults.model > CLI flag > WARDEN_MODEL env var > SDK default
  // sdkModel is undefined when no model is explicitly configured (lets SDK use its default).
  // logModel records what was used for JSONL logs (sentinel when no explicit model).
  const sdkModel = defaultModel;
  const logModel = resolveCliLogModel(config, options.model);
  const runnerOptions: SkillRunnerOptions = {
    apiKey,
    model: sdkModel,
    runtime: defaultRuntime,
    pathToClaudeCodeExecutable,
    auxiliaryModel: defaultAuxiliaryModel,
    auxiliaryEffort: config?.defaults?.auxiliary?.effort,
    synthesisModel: defaultSynthesisModel,
    abortController,
    maxTurns: config?.defaults?.agent?.maxTurns ?? config?.defaults?.maxTurns,
    effort: defaultEffort,
    maxOutputTokens: config?.defaults?.agent?.maxOutputTokens,
    turnTimeoutMs: config?.defaults?.agent?.turnTimeoutMs,
    batchDelayMs: config?.defaults?.batchDelayMs,
    maxContextFiles: config?.defaults?.slicing?.maxContextFiles,
    ignore: config?.defaults?.ignore,
    scan: config?.defaults?.scan,
    slicing: config?.defaults?.slicing,
    auxiliaryMaxRetries:
      config?.defaults?.auxiliary?.maxRetries ??
      config?.defaults?.auxiliaryMaxRetries,
    verifyFindings: config?.defaults?.verification?.enabled !== false,
    captureTraces: options.traces,
    historicalEvidence: renderHistoricalMemory(recalledMemories),
  };
  const specs: RunSkillSpec[] = skillsToRun.map(({ skill, remote, filters, reviewer, ...skillOptions }) => ({
    name: skill,
    skill,
    remote,
    ...(reviewer && { reviewer }),
    failOn: options.failOn,
    context: filterContextByPaths(context, filters),
    runnerOptions: mergeSkillRunnerOptions(runnerOptions, skillOptions),
  }));
  const invalidModelSelector = findInvalidPiModelSelector(specs);
  if (invalidModelSelector) {
    reportInvalidPiModelSelector(reporter, invalidModelSelector);
    const failure = emitInvalidPiModelSelectorRunLog(repoPath ?? cwd, options, invalidModelSelector);
    await publishCliEarlyFailure({ service, context, ...failure, skills: skillsToRun, reporter });
    return 1;
  }
  let tasks: SkillTaskOptions[];
  const concurrency = options.parallel ?? config?.runner?.concurrency ?? DEFAULT_CONCURRENCY;
  try {
    tasks = await createSkillTasks({
      specs,
      repoPath,
      options,
      parallel: concurrency,
      reporter,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    reporter.error(message);
    const skillError: SkillError = {
      code: 'unknown',
      message,
      timestamp: new Date().toISOString(),
    };
    const run = emitEmptyRunLog(repoPath ?? cwd, options, skillError);
    await publishCliEarlyFailure({ service, context, run, error: skillError, skills: skillsToRun, reporter });
    return 1;
  }

  // Open the run's JSONL log before launching skills so `warden runs
  // follow <runId>` works from a second terminal while the run is live.
  const runId = generateRunId();
  const timestamp = new Date();
  const traceId = getTraceId();
  let headSha: string | undefined;
  try {
    headSha = getHeadSha(repoPath ?? cwd);
  } catch {
    // Not a git repo or HEAD is unborn — non-fatal
  }
  const runLog = initializeRunLog({
    repoPath: repoPath ?? cwd,
    runId,
    timestamp,
    traceId,
    headSha,
    model: logModel,
    outputPath: options.output,
    reporter,
    startTime,
  });

  // Run skills with Ink UI (TTY) or simple console output (non-TTY)
  failFastController = options.failFast ? new AbortController() : undefined;
  const taskOptions = {
    mode: reporter.mode,
    verbosity: reporter.verbosity,
    concurrency,
    failFastController,
    onChunkComplete: (skillName: string, chunk: ChunkAnalysisResult) => appendChunkToRunLog(runLog, skillName, chunk),
    onSkillComplete: (report: SkillReport) => appendReportToRunLog(runLog, report),
  };
  const results = reporter.mode.isTTY
    ? await runSkillTasksWithInk(tasks, taskOptions)
    : await runSkillTasks(tasks, taskOptions);

  // Process results and output
  const totalDuration = Date.now() - startTime;
  const effectiveMinConfidence = options.minConfidence ?? config?.defaults?.minConfidence ?? 'medium';
  const processed = processTaskResults(results, options.reportOn, effectiveMinConfidence);
  const exitCode = await outputResultsAndHandleFixes(processed, options, reporter, runLog, totalDuration, failFastController?.signal.aborted);
  await publishCliRun({
    service,
    context,
    processed,
    runLog,
    totalDuration,
    exitCode,
    reporter,
    recalledMemories,
    memoryRecallId: recall?.clientRecallId,
  });
  return exitCode;
}

async function runFileMode(filePatterns: string[], options: CLIOptions, reporter: Reporter): Promise<number> {
  const cwd = process.cwd();
  const config = loadOptionalConfig(options, findRepoPath(cwd));

  // Build context from files
  reporter.step('Building context from files...');
  const context = await buildFileEventContext({
    patterns: filePatterns,
    cwd,
    ignore: config?.defaults?.ignore,
    scan: config?.defaults?.scan,
  });

  const pullRequest = context.pullRequest;
  if (!pullRequest) {
    reporter.error('Failed to build context');
    return 1;
  }

  if (pullRequest.files.length === 0) {
    emitEmptyRunLog(cwd, options);
    if (!options.json) {
      reporter.blank();
      reporter.warning('No files matched the given patterns');
    }
    return 0;
  }

  reporter.success(`Found ${pullRequest.files.length} ${pluralize(pullRequest.files.length, 'file')}`);
  reporter.contextFiles(pullRequest.files);

  return runSkills(context, options, reporter);
}

/**
 * Parse git ref target into base and head refs.
 * Supports formats: "base..head", "base" (defaults head to HEAD)
 * Special case: "HEAD" alone means the HEAD commit (HEAD^..HEAD)
 */
function parseGitRef(ref: string): { base: string; head: string } {
  if (ref.includes('..')) {
    const [base, head] = ref.split('..');
    return { base: base || 'HEAD', head: head || 'HEAD' };
  }
  // Single ref: diff from that ref to HEAD
  // Special case: if ref is HEAD, diff from HEAD^ to see the current commit
  if (ref.toUpperCase() === 'HEAD') {
    return { base: 'HEAD^', head: 'HEAD' };
  }
  return { base: ref, head: 'HEAD' };
}

async function runGitRefMode(gitRef: string, options: CLIOptions, reporter: Reporter): Promise<number> {
  const cwd = process.cwd();
  let repoPath: string;

  // Find repo root
  try {
    repoPath = getRepoRoot(cwd);
  } catch {
    reporter.error('Not a git repository');
    return 1;
  }

  const { base, head } = parseGitRef(gitRef);

  // Validate base ref
  if (!refExists(base, repoPath)) {
    reporter.error(`Git ref does not exist: ${base}`);
    return 1;
  }

  // Validate head ref if specified
  if (head && !refExists(head, repoPath)) {
    reporter.error(`Git ref does not exist: ${head}`);
    return 1;
  }

  // Load config to get defaultBranch if available
  const configPath = resolveConfigPath(options, repoPath);
  const config = existsSync(configPath) ? loadWardenConfigFile(configPath) : null;
  applyWardenOfflinePolicy(options, config);

  // Build context from local git
  reporter.startContext(`Analyzing changes from ${gitRef}...`);
  const context = buildLocalEventContext({
    base,
    head,
    cwd: repoPath,
    defaultBranch: config?.defaults?.defaultBranch,
  });

  const pullRequest = context.pullRequest;
  if (!pullRequest) {
    reporter.error('Failed to build context');
    return 1;
  }

  if (pullRequest.files.length === 0) {
    emitEmptyRunLog(repoPath, options);
    if (!options.json) {
      reporter.renderEmptyState('No changes found');
      reporter.blank();
    }
    return 0;
  }

  reporter.contextFiles(pullRequest.files);

  return runSkills(context, options, reporter);
}

async function runConfigMode(options: CLIOptions, reporter: Reporter): Promise<number> {
  const cwd = process.cwd();
  let repoPath: string;
  const startTime = Date.now();

  // Find repo root
  try {
    repoPath = getRepoRoot(cwd);
  } catch {
    reporter.error('Not a git repository');
    return 1;
  }

  // Resolve config path
  const configPath = resolveConfigPath(options, repoPath);

  if (!existsSync(configPath)) {
    reporter.error(`Configuration file not found: ${configPath}`);
    reporter.tip('Create a warden.toml or specify targets: warden <files> --skill <name>');
    return 1;
  }

  // Load config
  const config = loadWardenConfigFile(configPath);
  applyWardenOfflinePolicy(options, config);
  const service = resolveCliService(options, config, reporter);

  // Build context from local git. By default, mirror PR-style analysis:
  // compare the configured/default branch merge base to HEAD.
  const localReviewBase = resolveLocalReviewBase(config.defaults?.defaultBranch, repoPath);
  const statusMessage = options.staged
    ? 'Analyzing staged changes...'
    : `Analyzing changes from ${localReviewBase.base} to HEAD...`;
  reporter.startContext(statusMessage);
  const context = buildLocalEventContext({
    base: options.staged ? 'HEAD' : localReviewBase.base,
    head: options.staged ? undefined : 'HEAD',
    cwd: repoPath,
    defaultBranch: localReviewBase.defaultBranch,
    staged: options.staged,
  });

  const pullRequest = context.pullRequest;
  if (!pullRequest) {
    reporter.error('Failed to build context');
    return 1;
  }

  if (pullRequest.files.length === 0) {
    const run = emitEmptyRunLog(repoPath, options);
    await publishCliEmptyRun({ service, context, run, reporter });
    if (!options.json) {
      if (options.staged) {
        reporter.renderEmptyState('No staged changes found');
      } else {
        reporter.renderEmptyState(
          `No changes found from ${pullRequest.baseBranch} to HEAD`,
          'Use --staged to analyze staged changes'
        );
      }
      reporter.blank();
    }
    return 0;
  }

  reporter.contextFiles(pullRequest.files);

  // Set global telemetry context and emit run metric
  setRepositoryScope(context.repository.fullName);
  emitRunMetric();

  // Resolve skills into triggers and match
  const resolvedTriggers = resolveSkillConfigs(config, options.model);
  const matchedTriggers = resolvedTriggers.filter((t) => matchTrigger(t, context, 'local'));

  // Filter by skill if specified
  const filtered = options.skill
    ? matchedTriggers.filter((t) => t.skill === options.skill)
    : matchedTriggers;

  // Deduplicate by skill name — prefer 'local' triggers (may have local-specific overrides)
  const seen = new Map<string, typeof filtered[number]>();
  for (const t of filtered) {
    const existing = seen.get(t.skill);
    if (!existing || (t.type === 'local' && existing.type !== 'local')) {
      seen.set(t.skill, t);
    }
  }
  const triggersToRun = [...seen.values()];

  if (triggersToRun.length === 0) {
    const run = emitEmptyRunLog(repoPath, options);
    await publishCliEmptyRun({ service, context, run, reporter });
    if (!options.json) {
      reporter.blank();
      if (options.skill) {
        reporter.warning(`No triggers matched for skill: ${options.skill}`);
      } else {
        reporter.warning('No triggers matched for the changed files');
      }
    }
    return 0;
  }

  // Display configuration section
  reporter.configTriggers(
    config.skills.length + Object.keys(config.plugins ?? {}).length,
    triggersToRun.length,
    triggersToRun.map((t) => ({ name: t.name, skill: t.skill }))
  );

  // Claude runtime can fall back to local Claude Code auth.
  const apiKey = getAnthropicApiKey();
  const pathToClaudeCodeExecutable = resolveClaudeCodeExecutablePath();

  const triggerRuntimes = triggersToRun.map((trigger) => ({
    runtime: options.runtime ?? trigger.runtime,
  }));
  const authFailure = needsClaudeAuth(triggerRuntimes)
    ? verifyClaudeAuthForRun({
      apiKey,
      pathToClaudeCodeExecutable,
      reporter,
      repoPath,
      options,
    })
    : undefined;
  if (authFailure) {
    await publishCliEarlyFailure({
      service,
      context,
      ...authFailure,
      skills: triggersToRun.map((trigger) => ({
        skill: trigger.skill,
        model: trigger.model,
        runtime: options.runtime ?? trigger.runtime,
      })),
      reporter,
    });
    return 1;
  }

  const recall = await recallCliMemory({
    service,
    context,
    skills: triggersToRun.map((trigger) => trigger.skill),
  });
  const recalledMemories = recall?.memories ?? [];

  // Build trigger tasks
  const effectiveMinConfidence = options.minConfidence ?? config.defaults?.minConfidence ?? 'medium';
  const specs: RunSkillSpec[] = triggersToRun.map((trigger) => ({
    name: trigger.name,
    displayName: trigger.skill,
    triggerName: trigger.name,
    skill: trigger.skill,
    remote: trigger.remote,
    ...(trigger.plugin && {
      reviewer: pluginReviewerTask({ ...trigger, plugin: trigger.plugin }, { repoPath, useProjectModules: true }),
    }),
    failOn: trigger.failOn ?? options.failOn,
    minConfidence: trigger.minConfidence ?? effectiveMinConfidence,
    context: filterContextByPaths(context, trigger.filters),
    runnerOptions: {
      apiKey,
      model: trigger.model,
      runtime: options.runtime ?? trigger.runtime,
      pathToClaudeCodeExecutable,
      effort: options.effort ?? trigger.effort,
      maxOutputTokens: trigger.maxOutputTokens,
      turnTimeoutMs: trigger.turnTimeoutMs,
      auxiliaryModel: trigger.auxiliaryModel,
      auxiliaryEffort: trigger.auxiliaryEffort,
      synthesisModel: trigger.synthesisModel,
      abortController,
      maxTurns: trigger.maxTurns,
      maxContextFiles: config.defaults?.slicing?.maxContextFiles,
      ignore: trigger.ignore,
      scan: trigger.scan,
      slicing: trigger.slicing,
      auxiliaryMaxRetries: trigger.auxiliaryMaxRetries,
      verifyFindings: trigger.verifyFindings,
      captureTraces: options.traces,
      historicalEvidence: renderHistoricalMemory(recalledMemories),
    },
  }));
  const invalidModelSelector = findInvalidPiModelSelector(specs);
  if (invalidModelSelector) {
    reportInvalidPiModelSelector(reporter, invalidModelSelector);
    const failure = emitInvalidPiModelSelectorRunLog(repoPath, options, invalidModelSelector);
    await publishCliEarlyFailure({
      service,
      context,
      ...failure,
      skills: triggersToRun.map((trigger) => ({
        skill: trigger.skill,
        model: trigger.model,
        runtime: options.runtime ?? trigger.runtime,
      })),
      reporter,
    });
    return 1;
  }
  let tasks: SkillTaskOptions[];
  const concurrency = options.parallel ?? config.runner?.concurrency ?? DEFAULT_CONCURRENCY;
  try {
    tasks = await createSkillTasks({
      specs,
      repoPath,
      options,
      parallel: concurrency,
      reporter,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    reporter.error(message);
    const skillError: SkillError = {
      code: 'unknown',
      message,
      timestamp: new Date().toISOString(),
    };
    const run = emitEmptyRunLog(repoPath, options, skillError);
    await publishCliEarlyFailure({
      service,
      context,
      run,
      error: skillError,
      skills: triggersToRun.map((trigger) => ({
        skill: trigger.skill,
        model: trigger.model,
        runtime: options.runtime ?? trigger.runtime,
      })),
      reporter,
    });
    return 1;
  }

  // Initialize the run's JSONL log up front so a second terminal can
  // `warden runs follow <runId>` while skills are still running.
  // Skill records are appended on each completion; the trailing summary
  // is appended in `outputResultsAndHandleFixes`.
  // Run-level model is the default (ignoring per-trigger overrides); per-skill models are on each report.
  const defaultModel = resolveCliLogModel(config, options.model);
  const runId = generateRunId();
  const timestamp = new Date();
  const traceId = getTraceId();
  let headSha: string | undefined;
  try {
    headSha = getHeadSha(repoPath);
  } catch {
    // Not a git repo or HEAD is unborn — non-fatal
  }
  const runLog = initializeRunLog({
    repoPath,
    runId,
    timestamp,
    traceId,
    headSha,
    model: defaultModel,
    outputPath: options.output,
    reporter,
    startTime,
  });

  // Run triggers with Ink UI (TTY) or simple console output (non-TTY)
  failFastController = options.failFast ? new AbortController() : undefined;
  const taskOptions = {
    mode: reporter.mode,
    verbosity: reporter.verbosity,
    concurrency,
    failFastController,
    onChunkComplete: (skillName: string, chunk: ChunkAnalysisResult) => appendChunkToRunLog(runLog, skillName, chunk),
    onSkillComplete: (report: SkillReport) => appendReportToRunLog(runLog, report),
  };
  const results = reporter.mode.isTTY
    ? await runSkillTasksWithInk(tasks, taskOptions)
    : await runSkillTasks(tasks, taskOptions);

  // Process results and output
  const totalDuration = Date.now() - startTime;
  const processed = processTaskResults(results, options.reportOn, effectiveMinConfidence);
  const exitCode = await outputResultsAndHandleFixes(processed, options, reporter, runLog, totalDuration, failFastController?.signal.aborted);
  await publishCliRun({
    service,
    context,
    processed,
    runLog,
    totalDuration,
    exitCode,
    reporter,
    recalledMemories,
    memoryRecallId: recall?.clientRecallId,
  });
  return exitCode;
}

async function runDirectSkillMode(options: CLIOptions, reporter: Reporter): Promise<number> {
  const cwd = process.cwd();
  let repoPath: string;

  // Find repo root
  try {
    repoPath = getRepoRoot(cwd);
  } catch {
    reporter.error('Not a git repository');
    return 1;
  }

  // Load config to get defaultBranch if available
  const configPath = resolveConfigPath(options, repoPath);
  const config = existsSync(configPath) ? loadWardenConfigFile(configPath) : null;
  applyWardenOfflinePolicy(options, config);

  // Build context from local git. By default, mirror PR-style analysis:
  // compare the configured/default branch merge base to HEAD.
  const localReviewBase = resolveLocalReviewBase(config?.defaults?.defaultBranch, repoPath);
  const statusMessage = options.staged
    ? 'Analyzing staged changes...'
    : `Analyzing changes from ${localReviewBase.base} to HEAD...`;
  reporter.startContext(statusMessage);
  const context = buildLocalEventContext({
    base: options.staged ? 'HEAD' : localReviewBase.base,
    head: options.staged ? undefined : 'HEAD',
    cwd: repoPath,
    defaultBranch: localReviewBase.defaultBranch,
    staged: options.staged,
  });

  const pullRequest = context.pullRequest;
  if (!pullRequest) {
    reporter.error('Failed to build context');
    return 1;
  }

  if (pullRequest.files.length === 0) {
    emitEmptyRunLog(repoPath, options);
    if (!options.json) {
      if (options.staged) {
        reporter.renderEmptyState('No staged changes found');
      } else {
        reporter.renderEmptyState(
          `No changes found from ${pullRequest.baseBranch} to HEAD`,
          'Use --staged to analyze staged changes'
        );
      }
      reporter.blank();
    }
    return 0;
  }

  reporter.contextFiles(pullRequest.files);

  return runSkills(context, options, reporter);
}

async function runCommand(options: CLIOptions, reporter: Reporter): Promise<number> {
  const rawTargets = options.targets ?? [];
  let targets = rawTargets;

  try {
    targets = expandTargetFileReferences(targets);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    reporter.error(message);
    return 1;
  }

  // --staged is only meaningful without explicit targets
  if (options.staged && rawTargets.length > 0) {
    reporter.warning('--staged is ignored when targets are specified');
  }

  // No targets with --skill → run skill directly on current branch changes
  if (rawTargets.length === 0) {
    if (options.skill) {
      return runDirectSkillMode(options, reporter);
    }
    return runConfigMode(options, reporter);
  }

  if (targets.length === 0) {
    return runFileMode([], options, reporter);
  }

  // Classify targets
  const { gitRefs, filePatterns } = classifyTargets(targets, { forceGit: options.git });

  // Can't mix git refs and file patterns
  if (gitRefs.length > 0 && filePatterns.length > 0) {
    reporter.error('Cannot mix git refs and file patterns');
    reporter.debug(`Git refs: ${gitRefs.join(', ')}`);
    reporter.debug(`Files: ${filePatterns.join(', ')}`);
    return 1;
  }

  // Multiple git refs not supported (yet)
  if (gitRefs.length > 1) {
    reporter.error('Only one git ref can be specified');
    return 1;
  }

  // Git ref mode
  const gitRef = gitRefs[0];
  if (gitRef) {
    return runGitRefMode(gitRef, options, reporter);
  }

  // File mode
  return runFileMode(filePatterns, options, reporter);
}

/** Parse CLI input, dispatch the selected command, and perform shutdown cleanup. */
export async function main(): Promise<void> {
  const { command, options, helpTarget, setupAppOptions, runsOptions, serviceOptions } = parseCliArgs();

  if (command === 'help') {
    showHelp(helpTarget);
    process.exit(0);
  }

  if (command === 'version') {
    showVersion();
    process.exit(0);
  }

  const reporter = createReporter(options);
  const originalCwd = process.cwd();
  const invocationCwd = resolveInvocationCwd(originalCwd, options.cwd);
  if (invocationCwd !== originalCwd) {
    try {
      process.chdir(invocationCwd);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      reporter.error(`Unable to change to ${invocationCwd}: ${message}`);
      process.exit(1);
      return;
    }
  }

  // Load environment variables from .env files at CLI entry point.
  // Try repo root first, fall back to cwd if not in a git repo.
  const cwd = process.cwd();
  let envDir = cwd;
  try {
    envDir = getRepoRoot(cwd);
  } catch {
    // Not in a git repo - use cwd
  }
  loadEnvFiles(envDir);
  initSentry('cli');

  // Show header (unless JSON output or quiet)
  if (!options.json) {
    reporter.header();
  }

  const exitCode = await Sentry.startSpan(
    { op: 'cli.command', name: `run ${command}` },
    async (span) => {
      span.setAttribute('cli.command', command);

      const traceId = getTraceId();
      if (traceId) {
        reporter.debug(`Trace ID: ${traceId}`);
      }

      switch (command) {
        case 'init':
          return runInit(options, reporter);
        case 'add':
          return runAdd(options, reporter);
        case 'setup-app':
          if (!setupAppOptions) {
            reporter.error('Missing setup-app options');
            process.exit(1);
          }
          return runSetupApp(setupAppOptions, reporter);
        case 'sync':
          return runSync(options, reporter);
        case 'runs':
          if (!runsOptions) {
            reporter.error('Missing runs options');
            process.exit(1);
          }
          return runRuns(runsOptions, options, reporter);
        case 'service':
          if (!serviceOptions) {
            reporter.error('Missing service command options');
            return 1;
          }
          return runServiceCommand(serviceOptions, options, reporter);
        case 'build':
          return runBuild(options, reporter, { abortController, interrupted });
        case 'improve':
          return runImprove(options, reporter, { abortController, interrupted });
        default:
          return runCommand(options, reporter);
      }
    },
  );

  // Run log and session cleanup after all output is complete (covers all exit paths)
  try {
    let cleanupRoot: string;
    try {
      cleanupRoot = getRepoRoot(cwd);
    } catch {
      cleanupRoot = cwd;
    }
    const cfgPath = resolve(cleanupRoot, 'warden.toml');
    const cfg = existsSync(cfgPath) ? loadWardenConfigFile(cfgPath) : undefined;
    await cleanupArtifacts({
      dir: join(cleanupRoot, '.warden', 'logs'),
      retentionDays: cfg?.logs?.retentionDays ?? 30,
      mode: cfg?.logs?.cleanup ?? 'ask',
      isTTY: reporter.mode.isTTY,
      reporter,
    });
  } catch (err) {
    // Re-throw user abort so it propagates to the top-level handler for cleanup
    if (err instanceof UserAbortError) throw err;
    // Config load or cleanup failed — skip silently
  }

  await flushSentry();
  process.exit(exitCode);
}
