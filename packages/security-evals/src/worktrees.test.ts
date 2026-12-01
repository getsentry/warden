import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensureClone, ensureWorktree, removeWorktree } from './worktrees.js';

function configuredEmail(): string {
  try {
    return execFileSync('git', ['config', '--get', 'user.email'], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

// CI runners have no git identity; keep a configured one so commits stay attributable locally.
const IDENTITY = configuredEmail() ? [] : ['-c', 'user.name=Warden Test', '-c', 'user.email=test@warden.dev'];

function git(args: string[], cwd: string): string {
  return execFileSync('git', [...IDENTITY, '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();
}

function commit(repo: string, content: string): string {
  writeFileSync(join(repo, 'app.py'), content);
  git(['add', 'app.py'], repo);
  git(['commit', '-q', '-m', content], repo);
  return git(['rev-parse', 'HEAD'], repo);
}

describe('ensureWorktree', () => {
  let root: string;
  let upstream: string;
  let clone: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'security-evals-'));
    upstream = join(root, 'upstream');
    clone = join(root, 'clone');
    git(['init', '-q', '--initial-branch=main', upstream], root);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('creates a detached worktree once and reuses it', async () => {
    const ref = commit(upstream, 'v1');
    git(['clone', '-q', upstream, clone], root);
    const worktrees = join(root, 'worktrees');

    const path = await ensureWorktree(clone, worktrees, ref);
    expect(path).toBe(join(worktrees, ref));
    expect(readFileSync(join(path, 'app.py'), 'utf8')).toBe('v1');
    expect(await ensureWorktree(clone, worktrees, ref)).toBe(path);

    await removeWorktree(clone, path);
    expect(existsSync(path)).toBe(false);
  });

  it('checks out a blobless clone, fetching blobs on demand', async () => {
    const ref = commit(upstream, 'v1');
    git(['config', 'uploadpack.allowFilter', 'true'], upstream);
    git(['clone', '-q', '--filter=blob:none', '--no-checkout', `file://${upstream}`, clone], root);

    const path = await ensureWorktree(clone, join(root, 'worktrees'), ref);
    expect(readFileSync(join(path, 'app.py'), 'utf8')).toBe('v1');
  });

  it('refuses a worktree that moved off its ref', async () => {
    const first = commit(upstream, 'v1');
    const second = commit(upstream, 'v2');
    git(['clone', '-q', upstream, clone], root);
    const worktrees = join(root, 'worktrees');
    const path = await ensureWorktree(clone, worktrees, first);
    git(['checkout', '-q', '--detach', second], path);

    await expect(ensureWorktree(clone, worktrees, first)).rejects.toThrow(`expected ${first}`);
  });
});

describe('ensureClone', () => {
  let root: string;
  let upstream: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'security-evals-'));
    upstream = join(root, 'upstream');
    git(['init', '-q', '--initial-branch=main', upstream], root);
    git(['config', 'uploadpack.allowAnySHA1InWant', 'true'], upstream);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('uses a local clone and fetches every missing ref in one go', async () => {
    commit(upstream, 'v1');
    const clone = join(root, 'clone');
    git(['clone', '-q', upstream, clone], root);
    const later = [commit(upstream, 'v2'), commit(upstream, 'v3')];
    git(['checkout', '-q', '--detach', 'HEAD~2'], upstream);
    git(['branch', '-q', '-f', 'main', 'HEAD'], upstream);

    const path = await ensureClone({ repository: 'o/r', refs: later, cacheDir: root, localPath: clone });
    expect(path).toBe(clone);
    for (const ref of later) {
      expect(git(['cat-file', '-t', ref], clone)).toBe('commit');
    }
  });

  it('rejects a local path that is not a clone', async () => {
    await expect(ensureClone({ repository: 'o/r', refs: [], cacheDir: root, localPath: tmpdir() }))
      .rejects.toThrow('is not a git checkout of o/r');
  });
});
