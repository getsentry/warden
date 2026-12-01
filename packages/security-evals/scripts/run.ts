#!/usr/bin/env tsx
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadResultsFile, mergeBaseline } from '../src/baseline.js';
import { filterEntries, groupShards, loadCaseEntries, loadCorpusEntries } from '../src/entries.js';
import { WARDEN_SKILLS_REF, laneConfig, resolveSuiteOptions } from '../src/options.js';
import { combineResults, renderMarkdown, serializeResults, summarize } from '../src/results.js';
import { prepareCheckouts } from '../src/worktrees.js';

// Each flag maps to WARDEN_SECURITY_EVALS_<ENV>; see src/options.ts for defaults.
const FLAGS = {
  'sentry-repo': 'SENTRY_REPO',
  'skills-repo': 'SKILLS_REPO',
  skills: 'SKILLS',
  entries: 'ENTRIES',
  repeats: 'REPEATS',
  runtime: 'RUNTIME',
  model: 'MODEL',
  effort: 'EFFORT',
  'aux-model': 'AUX_MODEL',
  'aux-effort': 'AUX_EFFORT',
  'judge-model': 'JUDGE_MODEL',
  'max-turns': 'MAX_TURNS',
  concurrency: 'CONCURRENCY',
  'shard-concurrency': 'SHARD_CONCURRENCY',
  'cache-dir': 'CACHE_DIR',
  output: 'OUTPUT',
  baseline: 'BASELINE',
} as const;

const PATH_FLAGS = new Set(['sentry-repo', 'skills-repo', 'cache-dir', 'output', 'baseline']);

const USAGE = `usage: pnpm evals:security [options]

Repositories are cloned (blobless) into <cache-dir>/repos on first use.

  --repo <owner/name=path>
                         Use an existing local clone instead. Repeatable
  --sentry-repo <path>   Same as --repo getsentry/sentry=<path>
  --skills-repo <path>   Same, for getsentry/warden-skills
  --skills <a,b>         Skills to run: security-review or any warden-skills skill
                         (default: security-review and the five wrdn-* skills)
  --entries <a,b>        Entry ids, or prefixes ending in * (default: all)
  --repeats <n>          Passes per shard (default: 1)
  --runtime, --model, --effort, --aux-model, --aux-effort
                         Model lane (default: pi, openrouter/x-ai/grok-4.5 high,
                         openrouter/openai/gpt-5.6-luna high)
  --judge-model <id>     Scoring model (default: openrouter/anthropic/claude-sonnet-4.6)
  --max-turns <n>        Agent turn cap (default: 100)
  --concurrency <n>      Concurrent chunks per skill (default: 4)
  --shard-concurrency <n>
                         Shards (repository + SHA) run at once (default: 4)
  --cache-dir <path>     Clones, worktrees and results (default: packages/security-evals/.cache)
  --output <path>        Results JSON (default: <cache-dir>/results.json)
  --baseline <path|none> Lanes to compare against (default: baseline/results.json)
  --remove-worktrees     Delete each worktree after its shard (CI disk limits)`;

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
    env[`WARDEN_SECURITY_EVALS_${name}`] = PATH_FLAGS.has(flag) && value !== 'none' ? callerPath(value) : value;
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

const options = resolveSuiteOptions(env);
const shards = groupShards(filterEntries([...loadCorpusEntries(), ...loadCaseEntries()], options.entries));

// Clone, fetch, and create the skills worktree once, here, so the vitest
// processes below only reuse them and never race on a clone.
await prepareCheckouts({
  shards,
  cacheDir: options.cacheDir,
  repos: options.repos,
  skillsRepo: options.skillsRepo,
  skillsRef: options.skills.some((skill) => skill !== 'security-review') ? WARDEN_SKILLS_REF : undefined,
});

// Roach runs the tests of one process one at a time, so shards run in
// parallel as separate vitest processes, each over its own slice.
const count = Math.min(options.shardConcurrency, shards.length);
const slicesDir = join(options.cacheDir, 'slices');
rmSync(slicesDir, { recursive: true, force: true });
mkdirSync(slicesDir, { recursive: true });
const sliceOutput = (index: number): string => join(slicesDir, `${index}.json`);

const statuses = await Promise.all(Array.from({ length: count }, (_, index) => new Promise<number>((done) => {
  const child = spawn('pnpm', ['exec', 'vitest', 'run', '--config', 'vitest.config.ts'], {
    cwd: resolve(import.meta.dirname, '..'),
    env: {
      ...env,
      WARDEN_SECURITY_EVALS_SLICE: `${index}/${count}`,
      WARDEN_SECURITY_EVALS_OUTPUT: sliceOutput(index),
    },
    stdio: 'inherit',
  });
  child.on('error', () => done(1));
  child.on('close', (code) => done(code ?? 1));
})));

const parts = Array.from({ length: count }, (_, index) => sliceOutput(index))
  .filter((path) => existsSync(path))
  .map((path) => loadResultsFile(path));
if (parts.length < count) {
  console.error(`${count - parts.length} of ${count} slices wrote no results`);
}
const results = combineResults(parts);
if (Object.keys(results.lanes).length > 0) {
  if (options.baseline && existsSync(options.baseline)) {
    const warnings = mergeBaseline(results, loadResultsFile(options.baseline), options.skills,
      (skill) => laneConfig(skill, options));
    for (const warning of warnings) console.warn(warning);
  }
  results.summary = summarize(results);
  mkdirSync(dirname(options.output), { recursive: true });
  writeFileSync(options.output, serializeResults(results));
  const markdown = renderMarkdown(results);
  console.log(`\n${markdown}\n\nResults: ${options.output}`);
  const stepSummary = process.env['GITHUB_STEP_SUMMARY'];
  if (stepSummary) appendFileSync(stepSummary, `${markdown}\n`);
}
process.exit(statuses.some((status) => status !== 0) || parts.length < count ? 1 : 0);
