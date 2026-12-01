import { execFile } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// Roach hands its proxy variables to test workers and refuses origins other
// than the model APIs, so git goes direct.
const PROXY_VARS = new Set(['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']);

async function git(args: string[], cwd: string, extraEnv: NodeJS.ProcessEnv = {}): Promise<string> {
  const env = Object.fromEntries(Object.entries({ ...process.env, ...extraEnv })
    .filter(([name]) => !PROXY_VARS.has(name)));
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8', env, maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

async function hasCommit(repoPath: string, ref: string): Promise<boolean> {
  try {
    // Without this, a blobless clone would fetch a missing commit during the check.
    await git(['cat-file', '-e', `${ref}^{commit}`], repoPath, { GIT_NO_LAZY_FETCH: '1' });
    return true;
  } catch {
    return false;
  }
}

// Git commands that write to one clone (worktree add and remove, lazy blob
// fetches) run one at a time per clone; evals run concurrently in one process.
const queues = new Map<string, Promise<unknown>>();

function serialized<T>(repoPath: string, task: () => Promise<T>): Promise<T> {
  const run = (queues.get(repoPath) ?? Promise.resolve()).then(task, task);
  queues.set(repoPath, run.catch(() => undefined));
  return run;
}

/**
 * Return a clone of `repository` that has every commit in `refs`. Uses
 * `localPath` when given; otherwise keeps one blobless clone per repository
 * under `<cacheDir>/repos/`, cloning it on first use. Missing commits are
 * fetched in one request.
 */
export async function ensureClone(args: {
  repository: string;
  refs: string[];
  cacheDir: string;
  localPath?: string;
}): Promise<string> {
  const { repository, refs, cacheDir, localPath } = args;
  let repoPath: string;
  if (localPath) {
    try {
      repoPath = await git(['rev-parse', '--show-toplevel'], resolve(localPath));
    } catch {
      throw new Error(`${resolve(localPath)} is not a git checkout of ${repository}.`);
    }
  } else {
    repoPath = join(cacheDir, 'repos', repository);
    if (!existsSync(join(repoPath, '.git'))) {
      mkdirSync(dirname(repoPath), { recursive: true });
      await git(['clone', '--quiet', '--filter=blob:none', '--no-checkout',
        `https://github.com/${repository}.git`, repoPath], cacheDir);
    }
  }

  // A restored cache can list worktrees an interrupted run never removed.
  await git(['worktree', 'prune'], repoPath);

  const missing: string[] = [];
  for (const ref of new Set(refs)) {
    if (!(await hasCommit(repoPath, ref))) missing.push(ref);
  }
  if (missing.length > 0) {
    await git(['fetch', '--quiet', 'origin', ...missing], repoPath);
  }
  return repoPath;
}

/** Return a detached worktree of `ref`, creating it once and reusing it after. */
export function ensureWorktree(repoPath: string, worktreesDir: string, ref: string): Promise<string> {
  return serialized(repoPath, async () => {
    const path = join(worktreesDir, ref);
    if (existsSync(path)) {
      const head = await git(['rev-parse', 'HEAD'], path);
      if (head !== ref) {
        throw new Error(`Worktree ${path} is at ${head}, expected ${ref}. Remove it and rerun.`);
      }
      return path;
    }
    mkdirSync(worktreesDir, { recursive: true });
    await git(['worktree', 'add', '--quiet', '--detach', path, ref], repoPath);
    return path;
  });
}

/** Remove a worktree created by `ensureWorktree`. CI uses this to cap disk use. */
export function removeWorktree(repoPath: string, path: string): Promise<void> {
  return serialized(repoPath, async () => {
    await git(['worktree', 'remove', '--force', path], repoPath);
  });
}

const SKILLS_REPOSITORY = 'getsentry/warden-skills';

/**
 * Get every clone the entries need, in parallel, plus a warden-skills worktree
 * at `skillsRef` when one is given. Idempotent: a second call with the same
 * cache and paths clones, fetches, and creates nothing.
 */
export async function prepareCheckouts(args: {
  entries: { repository: string; ref: string }[];
  cacheDir: string;
  /** Local clones to use instead of cached ones, keyed `owner/name`. */
  repos: Record<string, string | undefined>;
  skillsRepo?: string;
  skillsRef?: string;
}): Promise<{ clones: Map<string, string>; skillsWorktree?: string }> {
  const { entries, cacheDir, repos, skillsRepo, skillsRef } = args;
  const refsByRepo = new Map<string, string[]>();
  for (const entry of entries) {
    refsByRepo.set(entry.repository, [...(refsByRepo.get(entry.repository) ?? []), entry.ref]);
  }
  if (skillsRef) refsByRepo.set(SKILLS_REPOSITORY, [skillsRef]);
  const localPaths: Record<string, string | undefined> = { ...repos, [SKILLS_REPOSITORY]: skillsRepo };

  const clones = new Map(await Promise.all([...refsByRepo].map(async ([repository, refs]) => [
    repository,
    await ensureClone({ repository, refs, cacheDir, localPath: localPaths[repository] }),
  ] as const)));

  const skillsClone = clones.get(SKILLS_REPOSITORY);
  clones.delete(SKILLS_REPOSITORY);
  const skillsWorktree = skillsClone && skillsRef
    ? await ensureWorktree(skillsClone, join(cacheDir, 'skills-worktrees'), skillsRef)
    : undefined;
  return { clones, skillsWorktree };
}
