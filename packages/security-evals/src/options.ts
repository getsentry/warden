import { join } from 'node:path';
import { EffortSchema, RuntimeNameSchema, type Effort, type RuntimeName } from '@sentry/warden';

/**
 * Lanes when `--skills` is not given: builtin security-review plus the
 * warden-skills security skills production runs. Any other warden-skills
 * skill name works too.
 */
export const DEFAULT_SKILLS = [
  'security-review',
  'wrdn-authz',
  'wrdn-pii',
  'wrdn-data-exfil',
  'wrdn-code-execution',
  'wrdn-dos-review',
] as const;

/**
 * getsentry/warden-skills commit the wrdn-* lanes load from. Pinned so a
 * warden-skills edit cannot silently move results. Bump on purpose and rerun
 * the affected lanes.
 */
export const WARDEN_SKILLS_REF = 'daf01f970a28450627a8d2d61d9915a742a735e2';

const PACKAGE_DIR = join(import.meta.dirname, '..');

export interface SuiteOptions {
  /** Optional local clone per repository, keyed `owner/name`. Others are cloned into `cacheDir`. */
  repos: Record<string, string>;
  /** Optional local getsentry/warden-skills clone, used by wrdn-* lanes. */
  skillsRepo?: string;
  skills: string[];
  entries: string[];
  runtime: RuntimeName;
  model: string;
  effort: Effort;
  auxiliaryModel: string;
  auxiliaryEffort: Effort;
  judgeModel: string;
  maxTurns: number;
  /** Concurrent chunk analyses per skill. */
  concurrency: number;
  /** Worker processes `scripts/run.ts` asks vitest for, each over its own slice. */
  parallel: number;
  /** The slice of entries this vitest project runs; see `vitest.config.ts`. */
  slice: { index: number; count: number };
  cacheDir: string;
  /** Delete each worktree once every entry at its ref is done, for disk-limited CI runners. */
  removeWorktrees: boolean;
}

const PREFIX = 'WARDEN_SECURITY_EVALS_';

function list(value: string | undefined): string[] {
  return (value ?? '').split(',').map((item) => item.trim()).filter(Boolean);
}

/** Parse `owner/name=<path>` pairs. `--sentry-repo` is an alias for the getsentry/sentry pair. */
function repoPaths(value: string | undefined, sentryRepo: string | undefined): Record<string, string> {
  const repos: Record<string, string> = {};
  for (const pair of list(value)) {
    const split = pair.indexOf('=');
    const repository = pair.slice(0, split);
    const path = pair.slice(split + 1);
    if (split < 0 || !/^[\w.-]+\/[\w.-]+$/.test(repository) || !path) {
      throw new Error(`${PREFIX}REPOS entries look like owner/name=<path>, got ${pair}`);
    }
    repos[repository] = path;
  }
  if (sentryRepo) {
    if (repos['getsentry/sentry'] && repos['getsentry/sentry'] !== sentryRepo) {
      throw new Error('getsentry/sentry is set by both --repo and --sentry-repo; pass one');
    }
    repos['getsentry/sentry'] = sentryRepo;
  }
  return repos;
}

function positiveInt(name: string, value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${PREFIX}${name} must be a positive integer, got ${value}`);
  }
  return parsed;
}

function parseSlice(value: string | undefined): { index: number; count: number } {
  if (!value) return { index: 0, count: 1 };
  const match = /^(\d+)\/(\d+)$/.exec(value);
  const index = Number(match?.[1]);
  const count = Number(match?.[2]);
  if (!match || count < 1 || index >= count) {
    throw new Error(`${PREFIX}SLICE must look like <index>/<count> with index < count, got ${value}`);
  }
  return { index, count };
}

/**
 * Read suite options from `WARDEN_SECURITY_EVALS_*`. `scripts/run.ts` maps CLI
 * flags onto the same variables. Defaults match the production lane and the
 * corpus runbook (maxTurns 100, so a turn limit does not read as a miss).
 */
export function resolveSuiteOptions(env: NodeJS.ProcessEnv = process.env): SuiteOptions {
  const read = (name: string): string | undefined => env[`${PREFIX}${name}`]?.trim() || undefined;

  const skills = list(read('SKILLS'));
  const invalid = skills.filter((skill) => !/^[a-z0-9][a-z0-9-]*$/.test(skill));
  if (invalid.length > 0) {
    throw new Error(`Invalid skill names: ${invalid.join(', ')}`);
  }

  const cacheDir = read('CACHE_DIR') ?? join(PACKAGE_DIR, '.cache');

  return {
    repos: repoPaths(read('REPOS'), read('SENTRY_REPO')),
    skillsRepo: read('SKILLS_REPO'),
    skills: skills.length > 0 ? skills : [...DEFAULT_SKILLS],
    entries: list(read('ENTRIES')),
    runtime: RuntimeNameSchema.parse(read('RUNTIME') ?? 'pi'),
    model: read('MODEL') ?? 'openrouter/x-ai/grok-4.5',
    effort: EffortSchema.parse(read('EFFORT') ?? 'high'),
    auxiliaryModel: read('AUX_MODEL') ?? 'openrouter/openai/gpt-5.6-luna',
    auxiliaryEffort: EffortSchema.parse(read('AUX_EFFORT') ?? 'high'),
    judgeModel: read('JUDGE_MODEL') ?? 'openrouter/anthropic/claude-sonnet-4.6',
    maxTurns: positiveInt('MAX_TURNS', read('MAX_TURNS'), 100),
    concurrency: positiveInt('CONCURRENCY', read('CONCURRENCY'), 4),
    parallel: positiveInt('PARALLEL', read('PARALLEL'), 4),
    slice: parseSlice(read('SLICE')),
    cacheDir,
    removeWorktrees: read('REMOVE_WORKTREES') === '1',
  };
}
