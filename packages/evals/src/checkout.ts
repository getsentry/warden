import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { EvalCheckout } from './types.js';

/** One blobless clone per repository, reused across scenarios and runs. */
const CLONES_DIR = join(import.meta.dirname, '..', '.cache', 'repos');

/**
 * Temp dir prefix for every eval repo; roach.json normalizes paths with it.
 * Warden sees this path, so it must not name the case.
 */
export const EVAL_REPO_PREFIX = 'warden-repo-';

// Roach hands its proxy to test workers and only allows model APIs, so git goes direct.
const PROXY_VARS = new Set(['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']);

function git(args: string[], cwd: string, env: NodeJS.ProcessEnv = {}): string {
  return execFileSync('git', args, {
    cwd,
    env: Object.fromEntries(Object.entries({ ...process.env, ...env }).filter(([name]) => !PROXY_VARS.has(name))),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

function hasCommit(clone: string, ref: string): boolean {
  try {
    // Without GIT_NO_LAZY_FETCH, a blobless clone would fetch during the check.
    git(['cat-file', '-e', `${ref}^{commit}`], clone, { GIT_NO_LAZY_FETCH: '1' });
    return true;
  } catch {
    return false;
  }
}

/** Return the cached clone of `repository`, cloning it or fetching `ref` when needed. */
function ensureClone({ repository, ref }: EvalCheckout): string {
  const clone = join(CLONES_DIR, ...repository.split('/'));
  if (!existsSync(join(clone, '.git'))) {
    mkdirSync(dirname(clone), { recursive: true });
    git(['clone', '--quiet', '--filter=blob:none', '--no-checkout', `https://github.com/${repository}.git`, clone], CLONES_DIR);
  }
  // Drop worktrees of earlier scenarios; the runner deletes their directories.
  git(['worktree', 'prune'], clone);
  if (!hasCommit(clone, ref)) {
    git(['fetch', '--quiet', 'origin', ref], clone);
  }
  return clone;
}

/**
 * Set up an eval repo from a real commit: a detached worktree of `checkout.ref`
 * with two commits on top. `HEAD~1` adds the skill and deletes `files`; `HEAD`
 * restores `files`. The diff is exactly `files`, and the rest of the
 * repository is there for the agent to read.
 */
export function setupCheckoutRepo(
  checkout: EvalCheckout,
  files: string[],
  installSkill: (repoDir: string) => void,
  log: (msg: string) => void,
): string {
  const clone = ensureClone(checkout);
  // Warden sees the commit subject as the PR title, so it names files, not the case.
  const repoDir = mkdtempSync(join(tmpdir(), EVAL_REPO_PREFIX));
  git(['worktree', 'add', '--quiet', '--detach', repoDir, checkout.ref], clone);

  const commit = (message: string) => git([
    '-c', 'user.email=eval@warden.dev', '-c', 'user.name=Warden Eval', '-c', 'commit.gpgsign=false',
    'commit', '--quiet', '--no-verify', '-m', message,
  ], repoDir);

  installSkill(repoDir);
  git(['add', '--force', '.warden'], repoDir);
  git(['rm', '--quiet', '--cached', '--', ...files], repoDir);
  commit('install eval skill');
  git(['add', '--', ...files], repoDir);
  commit(`Add ${files.join(', ')}`);

  log(`Checkout ready: ${checkout.repository}@${checkout.ref.slice(0, 12)} in ${repoDir} (${files.length} file(s))`);
  return repoDir;
}
