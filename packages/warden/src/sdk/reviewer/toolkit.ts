import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { inspect } from 'node:util';
import { z } from 'zod';
import type {
  AskOptions,
  OptionsSchema,
  ReviewSlice,
  ReviewFile,
  ReviewFinding,
  ReviewHunk,
  ReviewerModels,
  ReadFileResult,
  ReviewerSettings,
  RunSkillResult,
  SearchMatch,
  WardenPlugin,
  WardenToolkit,
} from '@sentry/warden-plugin-api';
import type { SkillDefinition } from '../../config/schema.js';
import { coalesceHunks, expandHunkContext, splitLargeHunks, type DiffHunk } from '../../diff/index.js';
import { Sentry, logger } from '../../sentry.js';
import { resolveSkillAsync } from '../../skills/loader.js';
import { matchGlob } from '../../triggers/matcher.js';
import type { ErrorCode, EventContext, Finding, UsageStats, VerifierRejections } from '../../types/index.js';
import { AsyncWorkQueue } from '../../utils/index.js';
import { GIT_NON_INTERACTIVE_ENV } from '../../utils/exec.js';
import { isRepoRelativePath, normalizePath } from '../../utils/path.js';
import { analyzeHunk, attachElapsedTime, formatHunkLineRange } from '../analyze.js';
import { createIntegrityGate } from '../integrity-gate.js';
import { postProcessFindings } from '../post-process.js';
import { SkillRunnerError, WardenAuthenticationError, classifyError, isAuthenticationErrorMessage, mapExtractionErrorCode, isProviderUnavailableMessage, isRetryableError, sanitizeErrorMessage } from '../errors.js';
import { generateShortId } from '../extract.js';
import { DEFAULT_RETRY_CONFIG, calculateRetryDelay, sleep } from '../retry.js';
import { aggregateUsage } from '../usage.js';
import { getRuntime, getRuntimeProviderOptions } from '../runtimes/index.js';
import { InvalidPiModelSelectorError, isPiModelSelector } from '../runtimes/model-selectors.js';
import type { SkillRunStatus } from '../runtimes/types.js';
import { isIgnoredPath } from '../scan-policy.js';
import { DEFAULT_ANALYSIS_CONCURRENCY, type AuxiliaryUsageEntry, type HunkAnalysisResult, type SkillRunnerOptions } from '../types.js';
import { classifyFiles } from './classify.js';
import type { HunkOrigin } from './pull-request.js';

/** One slice a skill's agent reviewed through `warden.runSkill`. */
export interface SliceRecord {
  /** Call order, so the report lists slices the way the reviewer asked for them. */
  order: number;
  filename: string;
  lineRange: string;
  result: HunkAnalysisResult;
  startedAt: number;
  durationMs: number;
}

/** Everything a reviewer spent and produced through the toolkit, for its report. */
export interface ReviewerLedger {
  /** Usage from `runAgent`, which counts as the reviewer's main model use. */
  agentUsage: UsageStats[];
  /** Usage from `ask`, `verify`, and extraction repair. */
  auxiliaryUsage: AuxiliaryUsageEntry[];
  /** Slices reviewed with `runSkill`. Aborted slices are left out. */
  slices: SliceRecord[];
  /** Slices a skill's own gate skipped before any model call. */
  gate: { ran: boolean; skippedSlices: number; pushScoped: boolean };
  /** Slices `warden.slice` made, per file. Files with none are left out. */
  plannedSlices: Map<string, number>;
  /** `runSkill` calls that passed the skill's gate. */
  sliceCalls: number;
  verifierRejections: VerifierRejections[];
  responseModels: string[];
}

/** An empty ledger for one reviewer run. */
export function emptyLedger(): ReviewerLedger {
  return {
    agentUsage: [],
    auxiliaryUsage: [],
    slices: [],
    gate: { ran: false, skippedSlices: 0, pushScoped: false },
    plannedSlices: new Map(),
    sliceCalls: 0,
    verifierRejections: [],
    responseModels: [],
  };
}

export interface ToolkitOptions {
  plugin: WardenPlugin;
  /** Checked plugin options. */
  options: unknown;
  context: EventContext;
  files: readonly ReviewFile[];
  origins: WeakMap<ReviewHunk, HunkOrigin>;
  /** Trigger path filters; `readFile` and `search` skip `ignorePaths`. */
  filters?: { paths?: string[]; ignorePaths?: string[] };
  settings: ReviewerSettings;
  /** Runner options. Its `analysisQueue` limits concurrent model calls across the run. */
  runner: SkillRunnerOptions;
  ledger: ReviewerLedger;
  /** Skills already loaded by name, such as the skill a built-in skill reviewer runs. */
  skills?: ReadonlyMap<string, SkillDefinition>;
  /** Called for each `warden.log` line. Defaults to Sentry logs only. */
  onLog?: (line: string) => void;
}

const AnswerSchema = z.object({ answer: z.string() });

/**
 * The schema the runtime asks with for a structured `warden.ask`. It accepts
 * any JSON, since the caller's `parse` checks the answer. A zod schema, from
 * any copy of zod 4, is shown to the model as JSON Schema.
 */
function questionSchema(schema: OptionsSchema<unknown>): z.ZodType {
  try {
    return z.unknown().meta(z.toJSONSchema(schema as z.ZodType));
  } catch {
    return z.unknown();
  }
}

/** Error codes for agent runs that did not succeed. Other statuses are `sdk_error`. */
const AGENT_STATUS_CODES: Partial<Record<SkillRunStatus, ErrorCode>> = {
  turn_limit: 'max_turns',
  provider_error: 'provider_unavailable',
  auth_error: 'auth_failed',
  aborted: 'aborted',
};
/** Errors that end the whole run, so `warden.ask` throws them even with a fallback. */
const STOP_CODES: ReadonlySet<ErrorCode> = new Set(['auth_failed', 'invalid_model_selector']);
const MAX_SEARCH_MATCHES = 200;
const MAX_READ_BYTES = 1_048_576;
const SEARCH_MAX_BUFFER = 16 * 1024 * 1024;

interface GitResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

function git(repoPath: string, args: string[], maxBuffer = MAX_READ_BYTES * 2): GitResult {
  const result = spawnSync('git', args, {
    cwd: repoPath,
    encoding: 'utf-8',
    env: { ...process.env, ...GIT_NON_INTERACTIVE_ENV },
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer,
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '', error: result.error };
}

/** The path relative to the repo root, or undefined when it points outside the repo. */
function repoRelative(repoPath: string, path: string): string | undefined {
  const root = resolve(repoPath);
  const relativePath = normalizePath(relative(root, resolve(root, path)));
  return isRepoRelativePath(relativePath) ? relativePath : undefined;
}

function readWorkingTreeFile(repoPath: string, path: string): ReadFileResult {
  const full = join(repoPath, path);
  if (!existsSync(full) || !statSync(full).isFile()) return { ok: false, reason: 'not_found' };
  // A symlink can point outside the repo, so check where the file really is.
  if (repoRelative(realpathSync(repoPath), realpathSync(full)) === undefined) {
    return { ok: false, reason: 'outside_repo' };
  }
  if (statSync(full).size > MAX_READ_BYTES) return { ok: false, reason: 'too_large' };
  return { ok: true, text: readFileSync(full, 'utf-8') };
}

const AGENT_SYSTEM_PROMPT = `<role>
You are a Warden reviewer agent. Use read-only tools to inspect the repository. Never change files.
</role>`;

/** Fallback criteria for `warden.verify` when no skill is named. */
function genericVerificationSkill(plugin: WardenPlugin): SkillDefinition {
  return {
    name: plugin.name,
    description: `Findings from the ${plugin.name} reviewer`,
    prompt: 'Keep findings that describe a real, concrete problem in the changed code.',
  };
}

/** Rebuild a raw diff hunk for a slice a plugin made itself. */
function diffHunkOf(slice: ReviewSlice): DiffHunk {
  const header = slice.header ? ` ${slice.header}` : '';
  const range = `@@ -${slice.oldStart},${slice.oldCount} +${slice.newStart},${slice.newCount} @@${header}`;
  return {
    oldStart: slice.oldStart,
    oldCount: slice.oldCount,
    newStart: slice.newStart,
    newCount: slice.newCount,
    ...(slice.header ? { header: slice.header } : {}),
    content: [range, ...slice.lines].join('\n'),
    lines: [...slice.lines],
  };
}

function formatLogPart(part: unknown): string {
  return typeof part === 'string' ? part : inspect(part, { depth: 4, breakLength: Infinity });
}

/** Give each finding an id so verification and reporting can track it. */
export function withFindingIds(findings: readonly ReviewFinding[]): Finding[] {
  return findings.map((finding) => ({ ...finding, id: finding.id ?? generateShortId() }) as Finding);
}

/** What `warden.runSkill` reports for a slice the skill's agent ran on. */
function skillResultOf(result: HunkAnalysisResult): RunSkillResult {
  if (result.failed) {
    return { status: 'failed', code: result.failureCode ?? 'unknown', message: result.failureMessage ?? 'unknown error' };
  }
  if (result.extractionFailed) {
    const message = result.extractionError ?? 'unknown extraction error';
    return { status: 'failed', code: mapExtractionErrorCode(result.extractionError), message };
  }
  return { status: 'reviewed', findings: result.findings };
}

/** Build the `warden` toolkit for one reviewer run. */
export function createToolkit(input: ToolkitOptions): WardenToolkit<unknown> {
  const { plugin, context, runner, ledger } = input;
  const runtimeName = runner.runtime ?? 'pi';
  const skills = new Map<string, Promise<SkillDefinition>>(
    [...(input.skills ?? [])].map(([name, skill]) => [name, Promise.resolve(skill)]),
  );
  const filesByPath = new Map(input.files.map((file) => [file.path, file]));
  const sliceHunks = new WeakMap<ReviewSlice, DiffHunk>();
  const gates = new Map<string, ReturnType<typeof createIntegrityGate>>();
  let sliceOrder = 0;
  let reviewStarted = false;
  const progress = new Map<string, { started: number; finished: number }>();
  // Slices a plugin made itself are not planned, so count at least the ones started.
  const plannedFor = (path: string, started: number): number => Math.max(ledger.plannedSlices.get(path) ?? 0, started);

  const concurrency = runner.parallel === false ? 1 : runner.concurrency ?? DEFAULT_ANALYSIS_CONCURRENCY;
  const queue = runner.analysisQueue ?? new AsyncWorkQueue(concurrency);
  const queued = <T>(work: () => Promise<T>): Promise<T> =>
    queue.run(work, { signal: runner.abortController?.signal });

  const ignored = (path: string): boolean =>
    isIgnoredPath(path, runner.ignore)
    || (input.filters?.ignorePaths ?? []).some((pattern) => matchGlob(pattern, path));

  const resolveSkill = (name: string): Promise<SkillDefinition> => {
    let skill = skills.get(name);
    if (!skill) {
      const shipped = plugin.root ? join(plugin.root, 'skills', name) : undefined;
      skill = shipped && existsSync(join(shipped, 'SKILL.md'))
        ? resolveSkillAsync(shipped)
        : resolveSkillAsync(name);
      skills.set(name, skill);
    }
    return skill;
  };

  const models: ReviewerModels = {
    agent: { model: runner.model, maxTurns: runner.maxTurns, effort: runner.effort },
    auxiliary: { model: runner.auxiliaryModel, effort: runner.auxiliaryEffort },
  };

  const prContext = context.pullRequest
    ? {
        repository: context.repository.fullName,
        changedFiles: context.pullRequest.number !== 0 ? context.pullRequest.files.map((f) => f.filename) : [],
        title: context.pullRequest.title,
        body: context.pullRequest.body,
        maxContextFiles: runner.maxContextFiles,
      }
    : undefined;

  // Auth and provider failures count toward the run's shared stop switch, as they do in the built-in loop.
  const recordingProviderFailures = async <T>(work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      const { code, message } = classifyError(error);
      if (code === 'auth_failed' || code === 'provider_unavailable') {
        runner.circuitBreaker?.recordFailure(code, sanitizeErrorMessage(message));
      }
      throw error;
    }
  };

  const originOf = (file: ReviewFile, hunk: ReviewHunk, tool: string): HunkOrigin => {
    const origin = input.origins.get(hunk);
    if (!origin || origin.path !== file.path) {
      throw new Error(`warden.${tool}: hunks must come from pr.files (got one for ${file.path})`);
    }
    return origin;
  };

  const throwIfStopped = (): void => {
    const reason = runner.circuitBreaker?.reason;
    if (reason) throw new SkillRunnerError(reason.message, { code: reason.code });
    if (runner.abortController?.signal.aborted) throw new SkillRunnerError('Review aborted', { code: 'aborted' });
  };

  const ask = ((question: string, options: AskOptions<unknown> = {}) => {
    const { schema, fallback, kind = 'ask' } = options;
    const attributes = { 'warden.plugin.name': plugin.name, 'warden.ask.kind': kind, 'warden.ask.structured': schema !== undefined };
    return Sentry.startSpan({ op: 'reviewer.ask', name: `ask ${kind}`, attributes }, async (span) => {
      try {
        const data = await recordingProviderFailures(async () => {
          const model = options.model ?? runner.auxiliaryModel;
          // Preflight checks the configured models, not a plugin's own `model`. Check it here, so a bad
          // name stops the run as `invalid_model_selector` instead of turning into the fallback.
          if (runtimeName === 'pi' && options.model && !isPiModelSelector(options.model)) {
            throw new InvalidPiModelSelectorError({ specName: plugin.name, option: 'auxiliaryModel', model: options.model });
          }
          const result = await queued(async () => {
            // Check again once a slot opens: the run may have stopped while this call waited.
            throwIfStopped();
            return getRuntime(runtimeName).runAuxiliary({
              task: 'reviewer_ask',
              agentName: plugin.name,
              apiKey: runner.apiKey,
              prompt: question,
              schema: schema ? questionSchema(schema) : AnswerSchema,
              model,
              effort: options.effort ?? runner.auxiliaryEffort,
              maxRetries: runner.auxiliaryMaxRetries,
            });
          });
          ledger.auxiliaryUsage.push({ agent: 'ask', usage: result.usage, model, runtime: runtimeName });
          if (!result.success) {
            if (isAuthenticationErrorMessage(result.error)) {
              throw new WardenAuthenticationError(undefined, { runtime: runtimeName });
            }
            const code = isProviderUnavailableMessage(result.error) ? 'provider_unavailable' : 'sdk_error';
            throw new SkillRunnerError(`warden.ask failed: ${result.error}`, { code });
          }
          // The provider answered, so earlier outages are no longer consecutive.
          runner.circuitBreaker?.recordSuccess();
          return result.data;
        });
        return schema ? schema.parse(data) : (data as z.infer<typeof AnswerSchema>).answer;
      } catch (error) {
        const { code, message } = classifyError(error);
        const stopped = STOP_CODES.has(code) || runner.circuitBreaker?.reason || runner.abortController?.signal.aborted;
        if (fallback === undefined || stopped) throw error;
        logger.warn(`warden.ask (${kind}) for ${plugin.name} returned its fallback: ${sanitizeErrorMessage(message)}`);
        span.setAttribute('warden.ask.fallback', true);
        return fallback;
      }
    });
  }) as WardenToolkit<unknown>['ask'];

  const log = (...parts: unknown[]): void => {
    const line = parts.map(formatLogPart).join(' ');
    logger.info(line, { 'warden.plugin.name': plugin.name });
    input.onLog?.(line);
  };

  return {
    options: input.options,
    models,
    settings: input.settings,

    async readFile(path) {
      const relative = repoRelative(context.repoPath, path);
      if (relative === undefined) return { ok: false, reason: 'outside_repo' };
      if (ignored(relative)) return { ok: false, reason: 'ignored' };
      const source = context.diffContextSource ?? { type: 'working-tree' };
      if (source.type === 'working-tree') return readWorkingTreeFile(context.repoPath, relative);
      const spec = source.type === 'git-index' ? `:${relative}` : `${source.ref}:${relative}`;
      const type = git(context.repoPath, ['cat-file', '-t', spec]);
      if (type.status !== 0 && type.stderr.includes('does not exist')) return { ok: false, reason: 'not_found' };
      if (type.status !== 0) throw new Error(`warden.readFile: git cat-file ${spec} failed: ${type.stderr.trim()}`);
      if (type.stdout.trim() !== 'blob') return { ok: false, reason: 'not_found' };
      const size = git(context.repoPath, ['cat-file', '-s', spec]);
      if (Number(size.stdout.trim()) > MAX_READ_BYTES) return { ok: false, reason: 'too_large' };
      const shown = git(context.repoPath, ['cat-file', 'blob', spec]);
      if (shown.status !== 0) throw new Error(`warden.readFile: git cat-file ${spec} failed: ${shown.stderr.trim()}`);
      return { ok: true, text: shown.stdout };
    },

    async search(text) {
      if (text.length === 0) throw new Error('warden.search: text must not be empty');
      const source = context.diffContextSource;
      const args = ['grep', '-n', '-I', '-F', '--no-color', '-e', text];
      if (source?.type === 'git-index') args.splice(1, 0, '--cached');
      if (source?.type === 'git-ref') args.push(source.ref);
      const result = git(context.repoPath, args, SEARCH_MAX_BUFFER);
      // git grep exits 1 when nothing matches. Output past the buffer is cut, so keep what fit.
      const cut = result.error !== undefined && 'code' in result.error && result.error.code === 'ENOBUFS';
      if (result.status === 1 && !cut) return { matches: [], truncated: false };
      if (result.status !== 0 && !cut) throw new Error(`warden.search: git grep failed: ${result.stderr.trim() || result.error?.message}`);
      const rows = result.stdout.split('\n');
      if (cut) rows.pop();
      const prefix = source?.type === 'git-ref' ? `${source.ref}:` : '';
      const matches: SearchMatch[] = [];
      let truncated = cut;
      for (const row of rows) {
        const line = row.startsWith(prefix) ? row.slice(prefix.length) : row;
        const match = /^(.+?):(\d+):(.*)$/.exec(line);
        if (!match?.[1] || !match[2] || ignored(match[1])) continue;
        if (matches.length >= MAX_SEARCH_MATCHES) {
          truncated = true;
          break;
        }
        matches.push({ path: match[1], line: Number(match[2]), text: match[3] ?? '' });
      }
      return { matches, truncated };
    },

    ask,

    classifyFiles(files) {
      const attributes = { 'warden.plugin.name': plugin.name, 'warden.classify.files': files.length };
      return Sentry.startSpan({ op: 'reviewer.classify_files', name: 'classify files', attributes }, async (span) => {
        const result = await classifyFiles(files, ask);
        const byModel = result.files.filter((file) => file.by === 'model').length;
        const counts = new Map<string, number>();
        for (const file of result.files) counts.set(file.kind, (counts.get(file.kind) ?? 0) + 1);
        span.setAttributes({
          'warden.classify.by_rule': result.files.length - byModel,
          'warden.classify.by_model': byModel,
          'warden.classify.batches': result.batches.length,
          ...Object.fromEntries([...counts].map(([kind, count]) => [`warden.classify.kind.${kind}`, count])),
        });
        const kinds = [...counts].map(([kind, count]) => `${kind} ${count}`).join(', ');
        const batches = result.batches.length > 0 ? ` in batches of ${result.batches.join(', ')}` : '';
        log(`Classified ${files.length} files: ${files.length - byModel} by rules, ${byModel} by the model${batches} (${kinds})`);
        return result.files;
      });
    },

    async runAgent(prompt, options = {}) {
      return Sentry.startSpan(
        { op: 'reviewer.run_agent', name: `run agent ${plugin.name}`, attributes: { 'warden.plugin.name': plugin.name } },
        () => queued(() => recordingProviderFailures(async () => {
          const runtime = getRuntime(runtimeName);
          const systemPrompt = options.system ? `${AGENT_SYSTEM_PROMPT}\n\n${options.system}` : AGENT_SYSTEM_PROMPT;
          const retry = { ...DEFAULT_RETRY_CONFIG, ...runner.retry };
          let lastError: unknown;
          for (let attempt = 0; attempt <= retry.maxRetries; attempt++) {
            throwIfStopped();
            try {
              const { result, authError } = await runtime.runSkill({
                apiKey: runner.apiKey,
                systemPrompt,
                userPrompt: prompt,
                repoPath: context.repoPath,
                skillName: `${plugin.name}:agent`,
                skillRoot: plugin.root,
                options: {
                  model: options.model ?? runner.model,
                  maxTurns: capTurns(options.maxTurns, runner.maxTurns),
                  effort: options.effort ?? runner.effort,
                  abortController: runner.abortController,
                },
                providerOptions: getRuntimeProviderOptions(runtimeName, {
                  pathToClaudeCodeExecutable: runner.pathToClaudeCodeExecutable,
                }),
              });
              if (authError) throw new WardenAuthenticationError(authError, { runtime: runtimeName });
              if (!result) throw new SkillRunnerError('Agent returned no result', { code: 'sdk_error' });
              ledger.agentUsage.push(result.usage);
              if (result.responseModel) ledger.responseModels.push(result.responseModel);
              if (result.status === 'success') {
                runner.circuitBreaker?.recordSuccess();
                return result.text;
              }
              if (result.errors.some(isAuthenticationErrorMessage)) {
                throw new WardenAuthenticationError(undefined, { runtime: runtimeName });
              }
              const message = `Agent run failed: ${result.errors.join('; ') || result.status}`;
              if (result.status === 'provider_error' && attempt < retry.maxRetries) {
                lastError = new SkillRunnerError(message, { code: 'provider_unavailable' });
              } else {
                throw new SkillRunnerError(message, { code: AGENT_STATUS_CODES[result.status] ?? 'sdk_error' });
              }
            } catch (error) {
              if (!isRetryableError(error) || attempt >= retry.maxRetries) throw error;
              lastError = error;
            }
            await sleep(calculateRetryDelay(attempt, retry), runner.abortController?.signal);
          }
          throw lastError;
        })),
      );
    },

    async runSkill(name, slice) {
      const skill = await resolveSkill(name);
      const file = filesByPath.get(slice.path);
      if (!file) throw new Error(`warden.runSkill: ${slice.path} is not a file in pr.files`);
      const hunk = sliceHunks.get(slice) ?? diffHunkOf(slice);
      const hunkCtx = expandHunkContext(context.repoPath, file.path, hunk, {
        contextLines: runner.contextLines,
        contentSource: context.diffContextSource,
      });

      let gate = gates.get(skill.name);
      if (!gates.has(skill.name)) gates.set(skill.name, (gate = createIntegrityGate(skill, context)));
      if (gate) {
        ledger.gate.ran = true;
        ledger.gate.pushScoped ||= gate.pushScoped;
      }
      if (gate && !gate.keep(hunkCtx)) {
        ledger.gate.skippedSlices++;
        // A skipped slice is not reviewed, so it does not count toward the file's progress.
        const planned = ledger.plannedSlices.get(file.path);
        if (planned !== undefined) ledger.plannedSlices.set(file.path, planned - 1);
        return { status: 'skipped', reason: 'not_relevant' };
      }

      const order = sliceOrder++;
      ledger.sliceCalls++;
      const lineRange = formatHunkLineRange(hunkCtx);
      const abortController = runner.abortController;
      const callbacks = runner.callbacks;
      const fileIndex = input.files.indexOf(file);
      if (!reviewStarted) {
        reviewStarted = true;
        callbacks?.onReviewStart?.(input.files.flatMap((f) => {
          const slices = ledger.plannedSlices.get(f.path);
          return slices ? [{ filename: f.path, chunks: slices }] : [];
        }));
      }
      return queue.run(async (): Promise<RunSkillResult> => {
        if (abortController?.signal.aborted) {
          return { status: 'failed', code: 'aborted', message: 'The run stopped before this slice was reviewed' };
        }
        const done = progress.get(file.path) ?? { started: 0, finished: 0 };
        progress.set(file.path, done);
        const number = ++done.started;
        if (number === 1) callbacks?.onFileStart?.(file.path, fileIndex, input.files.length);
        callbacks?.onHunkStart?.(file.path, number, plannedFor(file.path, number), lineRange);
        const startedAt = Date.now();
        const result = await analyzeHunk(skill, hunkCtx, context.repoPath, runner, {
          lineRange,
          onLargePrompt: callbacks?.onLargePrompt && ((range, chars, tokens) => callbacks.onLargePrompt?.(file.path, range, chars, tokens)),
          onPromptSize: callbacks?.onPromptSize && ((range, system, user, total, tokens) => callbacks.onPromptSize?.(file.path, range, system, user, total, tokens)),
          onRetry: callbacks?.onRetry && ((range, attempt, max, error, delay) => callbacks.onRetry?.(file.path, range, attempt, max, error, delay)),
          onExtractionFailure: callbacks?.onExtractionFailure && ((range, error, preview) => callbacks.onExtractionFailure?.(file.path, range, error, preview)),
          onExtractionResult: callbacks?.onExtractionResult && ((range, count, method) => callbacks.onExtractionResult?.(file.path, range, count, method)),
          onHunkFailed: callbacks?.onHunkFailed && ((range, error) => callbacks.onHunkFailed?.(file.path, range, error)),
        }, prContext).catch((error: unknown) => {
          // A thrown error ends the whole run, so stop the other slices too.
          abortController?.abort();
          throw error;
        });
        attachElapsedTime(result.findings, callbacks?.skillStartTime);
        ledger.slices.push({ order, filename: file.path, lineRange, result, startedAt, durationMs: Date.now() - startedAt });
        if (result.auxiliaryUsage) ledger.auxiliaryUsage.push(...result.auxiliaryUsage);
        if (result.responseModel) ledger.responseModels.push(result.responseModel);
        callbacks?.onHunkComplete?.(file.path, number, result.findings, result.usage);
        callbacks?.onChunkComplete?.({
          filename: file.path,
          model: runner.model,
          index: number,
          total: plannedFor(file.path, number),
          lineRange,
          findings: result.findings,
          usage: result.usage,
          durationMs: Date.now() - startedAt,
          failed: result.failed && result.failureCode !== 'aborted',
          extractionFailed: result.extractionFailed,
          failureCode: result.failureCode,
          failureMessage: result.failureMessage,
          extractionError: result.extractionError,
          extractionPreview: result.extractionPreview,
          auxiliaryUsage: result.auxiliaryUsage,
          trace: result.trace,
        });
        done.finished++;
        if (done.finished === plannedFor(file.path, number)) callbacks?.onFileComplete?.(file.path, fileIndex, input.files.length);
        return skillResultOf(result);
      }, { delayMs: runner.parallel === false ? 0 : runner.batchDelayMs, signal: abortController?.signal });
    },

    slice(file, hunks = file.hunks) {
      const raw = hunks.map((hunk) => originOf(file, hunk, 'slice').hunk);
      const coalesce = runner.slicing?.coalesce;
      const split = splitLargeHunks(raw, { maxSliceSize: coalesce?.maxSliceSize });
      const merged = coalesce?.enabled === false
        ? split
        : coalesceHunks(split, { maxGapLines: coalesce?.maxGapLines, maxSliceSize: coalesce?.maxSliceSize });
      if (merged.length > 0) ledger.plannedSlices.set(file.path, (ledger.plannedSlices.get(file.path) ?? 0) + merged.length);
      return merged.map((hunk) => {
        const slice: ReviewSlice = {
          path: file.path,
          oldStart: hunk.oldStart,
          oldCount: hunk.oldCount,
          newStart: hunk.newStart,
          newCount: hunk.newCount,
          ...(hunk.header ? { header: hunk.header } : {}),
          lines: hunk.lines,
        };
        sliceHunks.set(slice, hunk);
        return slice;
      });
    },

    async verify(findings, skillName = plugin.skill) {
      const candidates = withFindingIds(findings);
      if (runner.postProcessFindings === false || candidates.length === 0) return candidates;
      const skill = skillName ? await resolveSkill(skillName) : genericVerificationSkill(plugin);
      const processed = await postProcessFindings(candidates, {
        skill,
        repoPath: context.repoPath,
        apiKey: runner.apiKey,
        runtime: runner.runtime,
        auxiliaryModel: runner.auxiliaryModel,
        auxiliaryEffort: runner.auxiliaryEffort,
        synthesisModel: runner.synthesisModel,
        auxiliaryMaxRetries: runner.auxiliaryMaxRetries,
        verifyFindings: input.settings.verification.enabled,
        maxTurns: runner.maxTurns,
        abortController: runner.abortController,
        pathToClaudeCodeExecutable: runner.pathToClaudeCodeExecutable,
        prContext,
        onFindingProcessing: runner.callbacks?.onFindingProcessing,
      });
      ledger.auxiliaryUsage.push(...processed.auxiliaryUsage);
      if (processed.verifierRejections) ledger.verifierRejections.push(processed.verifierRejections);
      return processed.findings;
    },

    log,

    spent() {
      const { inputTokens, outputTokens, costUSD } = ledgerUsage(ledger);
      return { inputTokens, outputTokens, costUSD };
    },
  };
}

/**
 * The turn limit for one agent loop. The configured `maxTurns` (trigger, then
 * plugin section, then `[defaults]`) is a ceiling: a plugin may ask for fewer
 * turns, never more.
 */
export function capTurns(requested: number | undefined, configured: number | undefined): number | undefined {
  if (requested === undefined) return configured;
  return configured === undefined ? requested : Math.min(requested, configured);
}

/** Everything a reviewer has spent on models so far, from its ledger. */
export function ledgerUsage(ledger: ReviewerLedger): UsageStats {
  return aggregateUsage([
    ...ledger.agentUsage,
    ...ledger.auxiliaryUsage.map((entry) => entry.usage),
    // A slice's own auxiliary usage is already in auxiliaryUsage.
    ...ledger.slices.map((slice) => slice.result.usage),
  ]);
}
