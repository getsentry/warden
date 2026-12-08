import { basename, join, dirname } from 'node:path';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { runLocalReviewer, runLocalSkill } from '@sentry/warden';
import { EVAL_REPO_PREFIX, setupCheckoutRepo } from './checkout.js';
import { evalFixtureRepoPath, singleEvalFixtureSourceRepository } from './fixtures.js';
import { formatEvalId } from './names.js';
import type { EvalMeta } from './types.js';
import type { Effort, Finding, FindingProcessingEvent, RuntimeName, SkillReport } from '@sentry/warden';
import type { WardenPlugin } from '@sentry/warden-plugin-api';

export interface RunEvalOptions {
  /** Anthropic API key */
  apiKey: string;
  /** Override the model from the YAML spec */
  model?: string;
  /** Override the runtime from the YAML spec */
  runtime?: RuntimeName;
  /** Model for auxiliary and synthesis calls. Uses the runtime default when unset. */
  auxiliaryModel?: string;
  /** Effort for the skill agent. Uses the runtime default when unset. */
  effort?: Effort;
  /** Effort for auxiliary and synthesis calls. Uses the runtime default when unset. */
  auxiliaryEffort?: Effort;
  /** Maximum turns per agent invocation. Keeps live evals bounded. */
  maxTurns?: number;
  /** Maximum wall-clock time for one Warden skill run before aborting. */
  timeoutMs?: number;
  /** Whether to run Warden's second-pass finding verifier. */
  verifyFindings?: boolean;
  /** Whether to run Warden post-processing. Disable for raw skill benchmarks. */
  postProcessFindings?: boolean;
  /** Analyze hunks concurrently, like the action does. Off by default. */
  parallel?: boolean;
  /** Plugin reviewer to run in place of the scenario's skill. The skill still sets up the eval repo. */
  plugin?: WardenPlugin;
  /** Enable verbose logging */
  verbose?: boolean;
}

export interface EvalSkillRunResult {
  /** Display name (e.g. "code-review/case") */
  name: string;
  /** Eval metadata */
  meta: EvalMeta;
  /** Skill report from the agent run */
  report: SkillReport;
  /** Verbose logs from the agent run */
  logs: string[];
  /** Duration of the skill run in ms */
  durationMs: number;
}

function copyFixtureIntoRepo(srcPath: string, repoDir: string): void {
  const destPath = join(repoDir, ...evalFixtureRepoPath(srcPath).split('/'));
  mkdirSync(dirname(destPath), { recursive: true });
  copyFileSync(srcPath, destPath);
}

function execGit(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/**
 * Copy the skill into `<repoDir>/.warden/skills`. A directory skill
 * (skill-name/SKILL.md) is copied whole to keep scripts/ and references/.
 */
function installEvalSkill(skillPath: string, repoDir: string): void {
  const skillSrcDir = dirname(skillPath);
  const skillDestDir = join(repoDir, '.warden', 'skills');
  mkdirSync(skillDestDir, { recursive: true });
  if (existsSync(join(skillSrcDir, 'SKILL.md'))) {
    cpSync(skillSrcDir, join(skillDestDir, basename(skillSrcDir)), { recursive: true });
  } else {
    copyFileSync(skillPath, join(skillDestDir, basename(skillPath)));
  }
}

/**
 * Set up a temporary git repository for an eval scenario.
 *
 * Creates a real git repo with a `main` commit containing the skill definition
 * and an `eval` branch containing only fixture files. This gives
 * the agent a real git environment to explore with Read/Grep and produces
 * real git diffs for the pipeline to parse. A scenario with `checkout` scans
 * its files inside a worktree of that commit instead; see `setupCheckoutRepo`.
 */
export function setupEvalRepo(meta: EvalMeta, log: (msg: string) => void): string {
  if (meta.checkout) {
    return setupCheckoutRepo(meta.checkout, meta.filePaths, (repoDir) => installEvalSkill(meta.skillPath, repoDir), log);
  }
  const tmpDir = mkdtempSync(join(tmpdir(), EVAL_REPO_PREFIX));

  try {
    const git = (args: string[]) => execGit(args, tmpDir);

    git(['init', '--initial-branch=main']);
    git(['config', 'user.email', 'eval@warden.dev']);
    git(['config', 'user.name', 'Warden Eval']);
    git(['config', 'commit.gpgsign', 'false']);
    git(['config', 'tag.gpgsign', 'false']);
    const sourceRepository = singleEvalFixtureSourceRepository(meta.filePaths);
    if (sourceRepository) {
      git(['remote', 'add', 'origin', `https://github.com/${sourceRepository}.git`]);
    }

    // Commit the skill on main so eval diffs contain only fixture code.
    installEvalSkill(meta.skillPath, tmpDir);

    for (const srcPath of meta.supportingFilePaths ?? []) {
      copyFixtureIntoRepo(srcPath, tmpDir);
    }

    git(['add', '.']);
    git(['commit', '-m', 'install eval skill']);
    git(['checkout', '-b', 'eval']);

    // Copy fixture files, preserving their path under the eval package fixtures.
    for (const srcPath of meta.filePaths) {
      copyFixtureIntoRepo(srcPath, tmpDir);
    }

    git(['add', '.']);
    // Warden sees this subject as the PR title, so it must not name the case.
    git(['commit', '-m', 'Add changes']);

    log(`Repo ready: ${tmpDir} (${meta.filePaths.length} file(s))`);
    return tmpDir;
  } catch (error) {
    // Clean up on partial failure so we don't leak temp directories
    rmSync(tmpDir, { recursive: true, force: true });
    throw error;
  }
}

function formatFinding(finding: Finding): string {
  const loc = finding.location ? `${finding.location.path}:${finding.location.startLine}` : 'general';
  return `${loc} "${finding.title}"`;
}

function formatFindingProcessingEvent(event: FindingProcessingEvent): string {
  const reason = event.reason ? ` (${event.reason})` : '';
  const replacement = event.replacement ? ` -> ${formatFinding(event.replacement)}` : '';
  return `Finding ${event.stage}:${event.action} ${formatFinding(event.finding)}${replacement}${reason}`;
}

/**
 * Run a single eval scenario through Warden's skill pipeline.
 *
 * The only thing mocked is the GitHub event payload (no real PR).
 * Everything else runs for real: git repo, diff parsing, SDK invocation,
 * agent with Read/Grep tools, and finding extraction.
 */
export async function runEvalSkill(
  meta: EvalMeta,
  options: RunEvalOptions
): Promise<EvalSkillRunResult> {
  const startTime = Date.now();
  const name = formatEvalId(meta);
  const logs: string[] = [];

  const log = (msg: string): void => {
    logs.push(`[${Date.now() - startTime}ms] ${msg}`);
    if (options.verbose) {
      console.log(`  [eval:${name}] ${msg}`);
    }
  };

  if (meta.filePaths.length === 0) {
    throw new Error(`No fixture files specified for eval: ${name}`);
  }
  log(`Fixture file(s): ${meta.filePaths.map((f) => f.split('/').pop()).join(', ')}`);

  let repoDir: string | undefined;

  try {
    repoDir = setupEvalRepo(meta, log);

    // Resolve skill from where setupEvalRepo placed it
    const skillSrcDir = dirname(meta.skillPath);
    const isDirectorySkill = existsSync(join(skillSrcDir, 'SKILL.md'));
    const skillPath = isDirectorySkill
      ? join(repoDir, '.warden', 'skills', basename(skillSrcDir))
      : join(repoDir, '.warden', 'skills', basename(meta.skillPath));

    const model = options.model ?? meta.model;
    const runtime = options.runtime ?? meta.runtime;
    log(`Running skill with model: ${model} [${runtime}]`);

    const abortController = options.timeoutMs ? new AbortController() : undefined;
    const timeout = options.timeoutMs
      ? setTimeout(() => {
          log(`Run timeout reached after ${options.timeoutMs}ms; aborting skill`);
          abortController?.abort();
        }, options.timeoutMs)
      : undefined;

    const runOptions = {
      // Checkout repos are a detached worktree; see setupCheckoutRepo.
      base: meta.checkout ? 'HEAD~1' : 'main',
      head: meta.checkout ? 'HEAD' : 'eval',
      cwd: repoDir,
      defaultBranch: 'main',
      apiKey: options.apiKey,
      model,
      runtime,
      auxiliaryModel: options.auxiliaryModel,
      synthesisModel: options.auxiliaryModel,
      effort: options.effort,
      auxiliaryEffort: options.auxiliaryEffort,
      maxTurns: options.maxTurns,
      abortController,
      verifyFindings: options.verifyFindings,
      postProcessFindings: options.postProcessFindings,
      verbose: options.verbose,
      parallel: options.parallel ?? false,
      // Every eval report carries per-hunk traces for introspection.
      captureTraces: true,
      callbacks: options.verbose
        ? {
            onFindingProcessing: (event: FindingProcessingEvent) => {
              log(formatFindingProcessingEvent(event));
            },
          }
        : undefined,
    };
    const { plugin } = options;
    const result = await (async () => {
      try {
        return plugin
          ? await runLocalReviewer({ ...runOptions, plugin, onLog: (line) => log(`[${plugin.name}] ${line}`) })
          : await runLocalSkill({ ...runOptions, skillPath });
      } finally {
        if (timeout) clearTimeout(timeout);
      }
    })();
    log(`Context built: ${result.context.pullRequest?.files.length ?? 0} file(s) from git diff`);
    log(plugin ? `Plugin reviewer: ${plugin.name}` : `Skill resolved: ${result.report.skill}`);

    const { report } = result;
    log(`Skill complete: ${report.findings.length} finding(s)`);
    for (const finding of report.findings) {
      const loc = finding.location ? ` (${finding.location.path}:${finding.location.startLine})` : '';
      log(`  [${finding.severity}] ${finding.title}${loc}`);
    }

    return {
      name,
      meta,
      report,
      logs,
      durationMs: Date.now() - startTime,
    };
  } finally {
    if (repoDir) {
      rmSync(repoDir, { recursive: true, force: true });
    }
  }
}
