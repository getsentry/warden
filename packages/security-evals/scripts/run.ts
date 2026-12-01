#!/usr/bin/env tsx
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { filterEntries, loadCaseEntries, loadCorpusEntries } from '../src/entries.js';
import { WARDEN_SKILLS_REF, resolveSuiteOptions } from '../src/options.js';
import { prepareCheckouts } from '../src/worktrees.js';

// Each flag maps to WARDEN_SECURITY_EVALS_<ENV>; see src/options.ts for defaults.
const FLAGS = {
  'sentry-repo': 'SENTRY_REPO',
  'skills-repo': 'SKILLS_REPO',
  skills: 'SKILLS',
  entries: 'ENTRIES',
  runtime: 'RUNTIME',
  model: 'MODEL',
  effort: 'EFFORT',
  'aux-model': 'AUX_MODEL',
  'aux-effort': 'AUX_EFFORT',
  'judge-model': 'JUDGE_MODEL',
  'max-turns': 'MAX_TURNS',
  concurrency: 'CONCURRENCY',
  parallel: 'PARALLEL',
  'cache-dir': 'CACHE_DIR',
} as const;

const PATH_FLAGS = new Set(['sentry-repo', 'skills-repo', 'cache-dir']);

const USAGE = `usage: pnpm evals:security [options]

Repositories are cloned (blobless) into <cache-dir>/repos on first use.
Model calls go through Roach, which replays any call it has recorded. Set
ROACH_TOKEN to use it, or ROACH_MODE=off to call models directly.

  --skills <a,b>         Skills to run: security-review or any warden-skills skill
                         (default: security-review and the five wrdn-* skills)
  --entries <a,b>        Entry ids, or prefixes ending in * (default: all)
  --parallel <n>         Worker processes, each over its own refs (default: 4)
  --repo <owner/name=path>
                         Use an existing local clone. Repeatable
  --sentry-repo <path>   Same as --repo getsentry/sentry=<path>
  --skills-repo <path>   Same, for getsentry/warden-skills
  --runtime, --model, --effort, --aux-model, --aux-effort
                         Model lane (default: pi, openrouter/x-ai/grok-4.5 high,
                         openrouter/openai/gpt-5.6-luna high)
  --judge-model <id>     Scoring model (default: openrouter/anthropic/claude-sonnet-4.6)
  --max-turns <n>        Agent turn cap (default: 100)
  --concurrency <n>      Concurrent chunks per skill (default: 4)
  --cache-dir <path>     Clones and worktrees (default: packages/security-evals/.cache)
  --remove-worktrees     Delete each worktree once its entries are done (CI disk limits)

Set VITEST_EVALS_JSON=<path> to also write vitest's JSON report.`;

const { values } = parseArgs({
  options: {
    ...Object.fromEntries(Object.keys(FLAGS).map((flag) => [flag, { type: 'string' as const }])),
    repo: { type: 'string', multiple: true },
    'remove-worktrees': { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});

if (values.help) {
  console.log(USAGE);
  process.exit(0);
}

// pnpm runs scripts from the package directory; INIT_CWD is where the caller ran it.
const callerPath = (path: string): string => resolve(process.env['INIT_CWD'] ?? process.cwd(), path);

const env: NodeJS.ProcessEnv = { ...process.env };
for (const [flag, name] of Object.entries(FLAGS)) {
  const value = (values as Record<string, unknown>)[flag];
  if (typeof value === 'string') {
    env[`WARDEN_SECURITY_EVALS_${name}`] = PATH_FLAGS.has(flag) ? callerPath(value) : value;
  }
}
if (values.repo) {
  env['WARDEN_SECURITY_EVALS_REPOS'] = values.repo.map((pair) => {
    const split = pair.indexOf('=');
    return split < 0 ? pair : `${pair.slice(0, split)}=${callerPath(pair.slice(split + 1))}`;
  }).join(',');
}
if (values['remove-worktrees']) {
  env['WARDEN_SECURITY_EVALS_REMOVE_WORKTREES'] = '1';
}
if (env['VITEST_EVALS_JSON']) {
  env['VITEST_EVALS_JSON'] = callerPath(env['VITEST_EVALS_JSON']);
}

// Clone and fetch once, here, so the vitest workers never race on a clone.
const options = resolveSuiteOptions(env);
const entries = filterEntries([...loadCorpusEntries(), ...loadCaseEntries()], options.entries);
const { clones, skillsWorktree } = await prepareCheckouts({
  entries,
  cacheDir: options.cacheDir,
  repos: options.repos,
  skillsRepo: options.skillsRepo,
  skillsRef: options.skills.some((skill) => skill !== 'security-review') ? WARDEN_SKILLS_REF : undefined,
});
env['WARDEN_SECURITY_EVALS_CHECKOUTS'] = JSON.stringify({ clones: Object.fromEntries(clones), skillsWorktree });
// One slice per worker; never more slices than refs, so none is empty.
env['WARDEN_SECURITY_EVALS_SLICES'] = String(Math.min(options.parallel, new Set(entries.map((entry) => entry.ref)).size));

const result = spawnSync('pnpm', ['exec', 'vitest', 'run', '--config', 'vitest.config.ts'], {
  cwd: resolve(import.meta.dirname, '..'),
  env,
  stdio: 'inherit',
});
process.exit(result.status ?? 1);
