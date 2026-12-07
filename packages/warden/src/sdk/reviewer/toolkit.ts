import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { inspect } from 'node:util';
import { z } from 'zod';
import type {
  ReviewChunk,
  ReviewFile,
  ReviewFinding,
  ReviewHunk,
  ReviewerModels,
  ReadFileResult,
  ReviewerSettings,
  SearchMatch,
  WardenPlugin,
  WardenToolkit,
} from '@sentry/warden-plugin-api';
import type { SkillDefinition } from '../../config/schema.js';
import { coalesceHunks, parsePatch, splitLargeHunks } from '../../diff/index.js';
import { Sentry, logger } from '../../sentry.js';
import { resolveSkillAsync } from '../../skills/loader.js';
import { matchGlob } from '../../triggers/matcher.js';
import type { ErrorCode, EventContext, Finding, SkillReport, UsageStats, VerifierRejections } from '../../types/index.js';
import { GIT_NON_INTERACTIVE_ENV } from '../../utils/exec.js';
import { isRepoRelativePath, normalizePath } from '../../utils/path.js';
import { runSkill } from '../analyze.js';
import { SkillRunnerError, WardenAuthenticationError, classifyError, isAuthenticationErrorMessage, isRetryableError, sanitizeErrorMessage } from '../errors.js';
import { generateShortId } from '../extract.js';
import { DEFAULT_RETRY_CONFIG, calculateRetryDelay, sleep } from '../retry.js';
import { getRuntime, getRuntimeProviderOptions } from '../runtimes/index.js';
import type { SkillRunStatus } from '../runtimes/types.js';
import { isIgnoredPath } from '../scan-policy.js';
import type { AuxiliaryUsageEntry, SkillRunnerOptions, SkipHunks } from '../types.js';
import { verifyFindings } from '../verify.js';
import type { HunkOrigin } from './pull-request.js';

/** Everything a reviewer spent and produced through the toolkit, for its report. */
export interface ReviewerLedger {
  /** Usage from `runAgent`, which counts as the reviewer's main model use. */
  agentUsage: UsageStats[];
  /** Usage from `ask` and `verify`. */
  auxiliaryUsage: AuxiliaryUsageEntry[];
  /** Reports from each `runSkill` call. */
  skillReports: SkillReport[];
  verifierRejections: VerifierRejections[];
  responseModels: string[];
}

export interface ToolkitOptions {
  plugin: WardenPlugin;
  /** Checked plugin options. */
  options: unknown;
  context: EventContext;
  origins: WeakMap<ReviewHunk, HunkOrigin>;
  /** Hunks an earlier run already reviewed. `runSkill` leaves them out. */
  skipHunks?: SkipHunks;
  /** Trigger path filters; `readFile` and `search` skip `ignorePaths`. */
  filters?: { paths?: string[]; ignorePaths?: string[] };
  settings: ReviewerSettings;
  /** Runner options. Its `analysisQueue` limits concurrent model calls across the run. */
  runner: SkillRunnerOptions;
  ledger: ReviewerLedger;
  /** Called for each `warden.log` line. Defaults to Sentry logs only. */
  onLog?: (line: string) => void;
}

const AnswerSchema = z.object({ answer: z.string() });

/** Error codes for agent runs that did not succeed. Other statuses are `sdk_error`. */
const AGENT_STATUS_CODES: Partial<Record<SkillRunStatus, ErrorCode>> = {
  turn_limit: 'max_turns',
  provider_error: 'provider_unavailable',
  auth_error: 'auth_failed',
  aborted: 'aborted',
};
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

/** Fallback criteria for `warden.verify` when the plugin names no skill. */
function genericVerificationSkill(plugin: WardenPlugin): SkillDefinition {
  return {
    name: plugin.name,
    description: `Findings from the ${plugin.name} reviewer`,
    prompt: 'Keep findings that describe a real, concrete problem in the changed code.',
  };
}

function formatLogPart(part: unknown): string {
  return typeof part === 'string' ? part : inspect(part, { depth: 4, breakLength: Infinity });
}

/** Give each finding an id so verification and reporting can track it. */
export function withFindingIds(findings: readonly ReviewFinding[]): Finding[] {
  return findings.map((finding) => ({ ...finding, id: finding.id ?? generateShortId() }) as Finding);
}

/** Build the `warden` toolkit for one reviewer run. */
export function createToolkit(input: ToolkitOptions): WardenToolkit<unknown> {
  const { plugin, context, runner, ledger } = input;
  const runtimeName = runner.runtime ?? 'pi';
  const skills = new Map<string, Promise<SkillDefinition>>();

  const queued = <T>(work: () => Promise<T>): Promise<T> =>
    runner.analysisQueue ? runner.analysisQueue.run(work, { signal: runner.abortController?.signal }) : work();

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

    ask(question, options = {}) {
      return recordingProviderFailures(async () => {
        throwIfStopped();
        const model = options.model ?? runner.auxiliaryModel;
        const result = await queued(() => getRuntime(runtimeName).runAuxiliary({
          task: 'reviewer_ask',
          agentName: plugin.name,
          apiKey: runner.apiKey,
          prompt: question,
          schema: AnswerSchema,
          model,
          effort: options.effort ?? runner.auxiliaryEffort,
          maxRetries: runner.auxiliaryMaxRetries,
        }));
        ledger.auxiliaryUsage.push({ agent: 'ask', usage: result.usage, model, runtime: runtimeName });
        if (!result.success) {
          if (isAuthenticationErrorMessage(result.error)) {
            throw new WardenAuthenticationError(undefined, { runtime: runtimeName });
          }
          throw new SkillRunnerError(`warden.ask failed: ${result.error}`, { code: 'sdk_error' });
        }
        return result.data.answer;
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
                  maxTurns: options.maxTurns ?? runner.maxTurns,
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

    async runSkill(name, files) {
      const skill = await resolveSkill(name);
      const keep = new Map<string, Set<number>>();
      for (const file of files) {
        for (const hunk of file.hunks) {
          const origin = originOf(file, hunk, 'runSkill');
          let indexes = keep.get(origin.path);
          if (!indexes) keep.set(origin.path, (indexes = new Set()));
          if (!input.skipHunks?.get(origin.path)?.has(origin.index)) indexes.add(origin.index);
        }
      }
      const source = context.pullRequest;
      if (!source || keep.size === 0) return [];
      const changes = source.files.filter((file) => keep.has(file.filename));
      const skipHunks = new Map<string, Set<number>>();
      for (const change of changes) {
        const indexes = keep.get(change.filename) ?? new Set<number>();
        const total = change.patch ? parsePatch(change.patch).length : 0;
        const skip = new Set<number>();
        for (let i = 0; i < total; i++) if (!indexes.has(i)) skip.add(i);
        if (skip.size > 0) skipHunks.set(change.filename, skip);
      }
      const report = await runSkill(skill, { ...context, pullRequest: { ...source, files: changes } }, {
        ...runner,
        skipHunks,
        verifyFindings: input.settings.verification.enabled,
        reviewer: plugin.name,
      });
      ledger.skillReports.push(report);
      return report.findings;
    },

    chunk(file: ReviewFile): ReviewChunk[] {
      const raw = file.hunks.map((hunk) => originOf(file, hunk, 'chunk').hunk);
      const coalesce = runner.chunking?.coalesce;
      const split = splitLargeHunks(raw, { maxChunkSize: coalesce?.maxChunkSize });
      const chunks = coalesce?.enabled === false
        ? split
        : coalesceHunks(split, { maxGapLines: coalesce?.maxGapLines, maxChunkSize: coalesce?.maxChunkSize });
      return chunks.map((hunk) => ({ path: file.path, newStart: hunk.newStart, newCount: hunk.newCount, lines: hunk.lines }));
    },

    async verify(findings, skillName) {
      const candidates = withFindingIds(findings);
      if (!input.settings.verification.enabled || candidates.length === 0) return candidates;
      const skill = skillName ? await resolveSkill(skillName) : genericVerificationSkill(plugin);
      const result = await verifyFindings(candidates, {
        repoPath: context.repoPath,
        skill,
        apiKey: runner.apiKey,
        runtime: runtimeName,
        model: runner.auxiliaryModel,
        maxTurns: runner.maxTurns,
        effort: runner.auxiliaryEffort,
        abortController: runner.abortController,
        pathToClaudeCodeExecutable: runner.pathToClaudeCodeExecutable,
        prContext,
        onFindingProcessing: runner.callbacks?.onFindingProcessing,
      });
      if (result.usage) {
        ledger.auxiliaryUsage.push({ agent: 'verification', usage: result.usage, model: runner.auxiliaryModel, runtime: runtimeName });
      }
      if (result.verifierRejections) ledger.verifierRejections.push(result.verifierRejections);
      return result.findings;
    },

    log(...parts) {
      const line = parts.map(formatLogPart).join(' ');
      logger.info(line, { 'warden.plugin.name': plugin.name });
      input.onLog?.(line);
    },
  };
}
