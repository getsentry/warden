/**
 * Local incremental baselines for the CLI.
 *
 * In CI, a baseline lives in a Warden check run: its `external_id` holds the
 * run fingerprint and its head commit is rebuilt into a PR diff. A local run
 * has no check runs, so it keeps the same facts on disk instead: the run
 * fingerprint, the branch, and the index of hunks the run reviewed. Both sides
 * implement `IncrementalBaselineSource`, and both hand `planIncrementalReview`
 * the same `ReviewedHunkIndex` for the same diff, so they skip the same hunks.
 *
 * Files live under the repository's git directory, `warden/baselines/`, which
 * git never commits or pushes. A fresh clone has none and reviews everything.
 * Baselines are kept per branch, so switching branches never reuses another
 * branch's review. A detached HEAD records nothing. Local fingerprints use
 * pull request number 0, since the branch already scopes the store.
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import type {
  IncrementalBaseline,
  IncrementalBaselineLookup,
  IncrementalBaselineSource,
} from '../action/incremental.js';
import { execGitNonInteractive } from '../utils/exec.js';

/** Baselines kept per branch; older ones are removed when a new one is saved. */
const MAX_BASELINES_PER_BRANCH = 20;

const StoredBaselineSchema = z.object({
  version: z.literal(1),
  externalId: z.string(),
  branch: z.string(),
  headSha: z.string(),
  /** The working tree had uncommitted changes, which the run reviewed too. */
  dirty: z.boolean(),
  savedAt: z.string(),
  reviewed: z.array(z.tuple([z.string(), z.number().int().positive()])),
});

type StoredBaseline = z.infer<typeof StoredBaselineSchema>;

/** Where the reviewed state came from, recorded for debugging. */
export interface LocalBaselineState {
  headSha: string;
  dirty: boolean;
}

/** A baseline source for local runs that can also record a finished run. */
export interface LocalBaselineStore extends IncrementalBaselineSource {
  /** Save the hunks a clean run reviewed under its fingerprint. */
  record(externalId: string, baseline: IncrementalBaseline & { dirty: boolean }): void;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Open the store for one branch under a git directory. */
export function createLocalBaselineStore(options: { gitDir: string; branch: string }): LocalBaselineStore {
  const dir = join(options.gitDir, 'warden', 'baselines', sha256(options.branch).slice(0, 16));
  const fileFor = (externalId: string) => join(dir, `${sha256(externalId).slice(0, 32)}.json`);

  return {
    // The trusted app only matters for check runs other apps can write; this
    // directory is only written by Warden runs on this machine.
    async baselineFor(externalId: string): Promise<IncrementalBaselineLookup> {
      let raw: string;
      try {
        raw = readFileSync(fileFor(externalId), 'utf8');
      } catch {
        return { reason: 'no_matching_check' };
      }
      const parsed = StoredBaselineSchema.safeParse(safeJson(raw));
      if (!parsed.success || parsed.data.externalId !== externalId || parsed.data.branch !== options.branch) {
        return { reason: 'diff_unreadable' };
      }
      return { baseline: { sha: parsed.data.headSha, reviewed: new Map(parsed.data.reviewed) } };
    },

    record(externalId, baseline) {
      const stored: StoredBaseline = {
        version: 1,
        externalId,
        branch: options.branch,
        headSha: baseline.sha,
        dirty: baseline.dirty,
        savedAt: new Date().toISOString(),
        reviewed: [...baseline.reviewed],
      };
      mkdirSync(dir, { recursive: true });
      const target = fileFor(externalId);
      const tmp = `${target}.${randomUUID()}.tmp`;
      writeFileSync(tmp, JSON.stringify(stored));
      renameSync(tmp, target);
      prune(dir);
    },
  };
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function prune(dir: string): void {
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => ({ path: join(dir, name), mtime: statSync(join(dir, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  for (const old of files.slice(MAX_BASELINES_PER_BRANCH)) {
    unlinkSync(old.path);
  }
}

/**
 * Open the local store for the branch checked out in `repoPath`, or return
 * undefined outside a git repository or on a detached HEAD.
 */
export function openLocalBaselineStore(repoPath: string): LocalBaselineStore | undefined {
  try {
    const branch = execGitNonInteractive(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoPath });
    if (!branch || branch === 'HEAD') return undefined;
    const common = execGitNonInteractive(['rev-parse', '--git-common-dir'], { cwd: repoPath });
    const gitDir = isAbsolute(common) ? common : join(repoPath, common);
    return createLocalBaselineStore({ gitDir, branch });
  } catch {
    return undefined;
  }
}
