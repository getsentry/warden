/**
 * Check history for incremental review: where earlier Warden runs on a pull
 * request left their marked checks, and what the PR diff looked like there.
 *
 * Lookups go cheapest first. On a push, the head the push replaced is almost
 * always the last reviewed one, so one check list on it usually finds the
 * baseline (`fast`). Only a miss walks the PR's earlier commits and
 * force-pushed heads (`slow`). The baseline's PR diff comes from local git
 * when the checkout can fetch it, and from the compare API otherwise.
 *
 * Only checks the trusted GitHub App wrote count. Any workflow on the PR can
 * write to the Actions cache, but only that app can write its own checks.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Octokit } from '@octokit/rest';
import { fetchPushChanges } from '../event/context.js';
import type { FileChange } from '../types/index.js';
import { GIT_NON_INTERACTIVE_ENV } from '../utils/exec.js';
import {
  buildReviewedHunkIndex,
  EXTERNAL_ID_PREFIX,
  readUncoveredMarker,
  SCOPE_ID_PREFIX,
  type BaselineLookupPath,
  type BaselineLookupStats,
  type PullRequestCheckHistory,
} from './incremental.js';

/** Earlier PR commits searched for a baseline check, newest first. */
const MAX_BASELINE_COMMITS = 10;

/** Heads replaced by force pushes or rebases, searched after the PR commits. */
const MAX_FORCE_PUSHED_HEADS = 5;

/** GitHub lists at most this many files for a pull request; a bigger local diff was never fully reviewed. */
const MAX_DIFF_FILES = 3000;

const FORCE_PUSHED_HEADS_QUERY = `
  query($owner: String!, $repo: String!, $number: Int!, $last: Int!) {
    repository(owner: $owner, name: $repo) {
      pullRequest(number: $number) {
        timelineItems(last: $last, itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT]) {
          nodes { ... on HeadRefForcePushedEvent { beforeCommit { oid } } }
        }
      }
    }
  }
`;

interface ForcePushedHeadsResponse {
  repository?: {
    pullRequest?: {
      timelineItems?: { nodes?: ({ beforeCommit?: { oid?: string } | null } | null)[] | null };
    } | null;
  } | null;
}

/** Files of a PR diff, as GitHub lists them. */
export type DiffFiles = Pick<FileChange, 'filename' | 'patch'>[];

/** An earlier head with a marked check under the requested key. */
export interface ReviewedHead {
  sha: string;
  /** Files the run behind the check did not review. */
  uncovered: ReadonlySet<string>;
  path: Exclude<BaselineLookupPath, 'none'>;
}

/** The two steps a baseline lookup needs, each going cheapest first. */
export interface ReviewHistory {
  /**
   * Newest earlier head with a marked check under any of `keys`, undefined
   * when there is none, or `unreadable` when GitHub could not list checks.
   */
  findReviewedHead(keys: readonly string[]): Promise<ReviewedHead | 'unreadable' | undefined>;
  /** The PR diff as it stood at `sha`, or undefined when it cannot be rebuilt. */
  diffAt(sha: string): Promise<{ files: DiffFiles; source: 'git' | 'api' } | undefined>;
  /** Path and GitHub call count so far, for a lookup that found nothing. */
  stats(): BaselineLookupStats;
}

/** Runs git in the checkout and returns stdout. Rejects when git fails. */
export type GitRunner = (args: readonly string[]) => Promise<string>;

/** Options for the check history of one pull request. */
export interface CheckHistoryOptions {
  owner: string;
  repo: string;
  pullNumber: number;
  headSha: string;
  baseSha: string;
  baseBranch: string;
  /** Event action. `opened` has no earlier run to find. */
  action?: string;
  /** Head the `synchronize` push replaced, from the event payload. */
  beforeSha?: string;
  /** Git in the PR checkout. Without it, diffs come from the compare API. */
  git?: GitRunner;
  warn?: (message: string) => void;
}

const execFileAsync = promisify(execFile);

/** Run git non-interactively in `cwd`. Output is capped so a huge diff fails over to the API. */
export function createGitRunner(cwd: string): GitRunner {
  return async (args) => {
    const { stdout } = await execFileAsync('git', [...args], {
      cwd,
      env: { ...process.env, ...GIT_NON_INTERACTIVE_ENV },
      timeout: 120_000,
      maxBuffer: 64 * 1024 * 1024,
      encoding: 'utf-8',
    });
    return stdout;
  };
}

/** Baselines are keyed by check id and the app that wrote the check. */
function baselineKey(externalId: string, app: string): string {
  return `${app}\n${externalId}`;
}

function lines(output: string): string[] {
  return output.split('\n').map((line) => line.trim()).filter(Boolean);
}

/**
 * Split `git diff` output into files the way GitHub lists them: the new path
 * (the old one for deletions) and the patch from the first hunk header.
 * Files with quoted paths are left out, so they are reviewed again rather
 * than matched under a wrong name.
 */
export function parseGitDiff(output: string): DiffFiles {
  const files: DiffFiles = [];
  for (const section of output.split(/^diff --git /m).slice(1)) {
    const body = section.split('\n');
    const newPath = body.find((line) => line.startsWith('+++ '))?.slice(4).replace(/\t$/, '');
    const oldPath = body.find((line) => line.startsWith('--- '))?.slice(4).replace(/\t$/, '');
    const path = newPath && newPath !== '/dev/null' ? newPath : oldPath;
    if (!path || path === '/dev/null' || path.startsWith('"')) continue;
    const firstHunk = body.findIndex((line) => line.startsWith('@@'));
    if (firstHunk === -1) continue;
    const patch = body.slice(firstHunk).join('\n').replace(/\n+$/, '');
    files.push({ filename: path.slice(2), patch });
  }
  return files;
}

/**
 * The PR diff at `sha` from local git: fetch it, find its merge base with
 * the base branch, and diff. A shallow checkout fetches only the PR's own
 * commits (`--shallow-exclude`) and then the merge base, so history stays
 * small. `fetchedBases` holds merge bases fetched earlier in the run, which
 * are on the base branch and must not count as PR commits. Undefined when
 * the merge base is not exactly one commit.
 */
async function gitDiffAt(
  git: GitRunner,
  sha: string,
  options: Pick<CheckHistoryOptions, 'baseBranch' | 'baseSha'>,
  fetchedBases: Set<string>
): Promise<DiffFiles | undefined> {
  let mergeBase: string;
  if ((await git(['rev-parse', '--is-shallow-repository'])).trim() === 'true') {
    await git(['fetch', '--no-tags', '--quiet', `--shallow-exclude=refs/heads/${options.baseBranch}`, 'origin', sha]);
    const exclude = [...fetchedBases].map((base) => `^${base}`);
    const walked = lines(await git(['rev-list', '--parents', sha, ...exclude])).map((line) => line.split(' '));
    const prCommits = new Set(walked.map(([commit]) => commit));
    // The parents outside the PR's commits are on the base branch. Git lists
    // shallow boundary commits with no parents, so read those from the commit.
    const outside = new Set<string>();
    for (const [commit, ...parents] of walked) {
      if (!commit) continue;
      const real = parents.length > 0
        ? parents
        : [...(await git(['cat-file', 'commit', commit])).matchAll(/^parent ([0-9a-f]+)$/gm)].map((match) => match[1] ?? '');
      for (const parent of real) {
        if (parent && !prCommits.has(parent)) outside.add(parent);
      }
    }
    if (outside.size !== 1) return undefined;
    [mergeBase] = [...outside] as [string];
    if (!fetchedBases.has(mergeBase)) {
      await git(['fetch', '--no-tags', '--quiet', '--depth=1', 'origin', mergeBase]);
      fetchedBases.add(mergeBase);
    }
  } else {
    await git(['fetch', '--no-tags', '--quiet', 'origin', sha, options.baseSha]);
    const bases = lines(await git(['merge-base', '--all', options.baseSha, sha]));
    if (bases.length !== 1) return undefined;
    [mergeBase] = bases as [string];
  }
  const diff = await git([
    '-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--find-renames', '--unified=3', mergeBase, sha,
  ]);
  const files = parseGitDiff(diff);
  return files.length <= MAX_DIFF_FILES ? files : undefined;
}

/**
 * Create the review history for one pull request. Check lists and diffs are
 * cached per SHA, so skills that share a run share its GitHub calls.
 */
export function createReviewHistory(octokit: Octokit, options: CheckHistoryOptions): ReviewHistory {
  const warn = options.warn ?? ((message: string) => console.warn(message));
  let githubCalls = 0;
  let walked = false;
  const fetchedBases = new Set<string>();
  // Fetches in one checkout share its shallow file, so git runs one diff at a time.
  let gitQueue: Promise<unknown> = Promise.resolve();
  const checks = new Map<string, Promise<Map<string, ReadonlySet<string>>>>();
  const diffs = new Map<string, Promise<{ files: DiffFiles; source: 'git' | 'api' } | undefined>>();
  let prCommits: Promise<string[]> | undefined;
  let forcePushed: Promise<string[]> | undefined;

  /** Marked checks on `sha` by key, with their uncovered files. Rejects when GitHub cannot list them. */
  const checksOn = (sha: string): Promise<Map<string, ReadonlySet<string>>> => {
    let found = checks.get(sha);
    if (!found) {
      found = (async () => {
        githubCalls++;
        const { data } = await octokit.checks.listForRef({
          owner: options.owner,
          repo: options.repo,
          ref: sha,
          filter: 'latest',
          per_page: 100,
        });
        const marked = new Map<string, ReadonlySet<string>>();
        for (const check of data.check_runs) {
          const id = check.external_id;
          const app = check.app?.slug;
          if (!(id?.startsWith(EXTERNAL_ID_PREFIX) || id?.startsWith(SCOPE_ID_PREFIX)) || !app) continue;
          if (!check.name.startsWith('warden: ') || check.status !== 'completed') continue;
          if (check.conclusion !== 'success' && check.conclusion !== 'neutral') continue;
          const uncovered = readUncoveredMarker(check.output?.text);
          if (uncovered) marked.set(baselineKey(id, app), uncovered);
        }
        return marked;
      })();
      checks.set(sha, found);
    }
    return found;
  };

  /** Earlier PR commits, newest first, without the head. */
  const listPrCommits = (): Promise<string[]> => {
    prCommits ??= octokit
      .paginate(
        octokit.pulls.listCommits,
        { owner: options.owner, repo: options.repo, pull_number: options.pullNumber, per_page: 100 },
        (response) => {
          githubCalls++;
          return response.data;
        }
      )
      .then((commits) =>
        commits.map((commit) => commit.sha).filter((sha) => sha !== options.headSha).reverse().slice(0, MAX_BASELINE_COMMITS)
      );
    return prCommits;
  };

  /** Heads replaced by force pushes, newest first. Empty when the timeline cannot be read. */
  const listForcePushed = (): Promise<string[]> => {
    forcePushed ??= (async () => {
      githubCalls++;
      try {
        const data = await octokit.graphql<ForcePushedHeadsResponse>(FORCE_PUSHED_HEADS_QUERY, {
          owner: options.owner,
          repo: options.repo,
          number: options.pullNumber,
          last: MAX_FORCE_PUSHED_HEADS,
        });
        const nodes = data.repository?.pullRequest?.timelineItems?.nodes ?? [];
        const shas = nodes.flatMap((node) => (node?.beforeCommit?.oid ? [node.beforeCommit.oid] : []));
        return [...new Set(shas.reverse())];
      } catch (error) {
        warn(`Incremental review: could not read force pushes, searching PR commits only: ${error}`);
        return [];
      }
    })();
    return forcePushed;
  };

  const hasEarlierHead = options.action !== 'opened';
  const before = options.beforeSha && options.beforeSha !== options.headSha ? options.beforeSha : undefined;

  const pick = (sha: string, marked: Map<string, ReadonlySet<string>>, keys: readonly string[], path: ReviewedHead['path']) => {
    for (const key of keys) {
      const uncovered = marked.get(key);
      if (uncovered) return { sha, uncovered, path };
    }
    return undefined;
  };

  return {
    async findReviewedHead(keys) {
      // A newly opened PR has no earlier run, and its checks carry its number.
      if (!hasEarlierHead) return undefined;

      if (before) {
        try {
          const hit = pick(before, await checksOn(before), keys, 'fast');
          if (hit) return hit;
        } catch {
          // A replaced head can be garbage collected. The slow path still has the PR commits.
        }
      }

      walked = true;
      let commits: string[];
      try {
        commits = await listPrCommits();
      } catch (error) {
        warn(`Incremental review: could not read earlier Warden checks, reviewing the full PR: ${error}`);
        return 'unreadable';
      }
      for (const sha of commits) {
        if (sha === before) continue;
        try {
          const hit = pick(sha, await checksOn(sha), keys, 'slow');
          if (hit) return hit;
        } catch (error) {
          warn(`Incremental review: could not read earlier Warden checks, reviewing the full PR: ${error}`);
          return 'unreadable';
        }
      }
      // A force push or rebase drops earlier heads from the PR's commits, but
      // GitHub keeps their checks. Without them every rebase starts over.
      for (const sha of await listForcePushed()) {
        if (sha === before || sha === options.headSha || commits.includes(sha)) continue;
        try {
          const hit = pick(sha, await checksOn(sha), keys, 'slow');
          if (hit) return hit;
        } catch {
          // A dropped head can be garbage collected. Skipping it only loses a baseline.
        }
      }
      return undefined;
    },

    diffAt(sha) {
      let diff = diffs.get(sha);
      if (!diff) {
        diff = (async () => {
          if (options.git) {
            try {
              const git = options.git;
              const run = gitQueue.then(() => gitDiffAt(git, sha, options, fetchedBases));
              gitQueue = run.catch(() => undefined);
              const files = await run;
              if (files) return { files, source: 'git' as const };
            } catch {
              // No fetch access or no git checkout. The compare API still works.
            }
          }
          try {
            // Three-dot compare yields the PR diff as it stood at `sha`. Files are
            // returned with the first page; per_page only limits the commit list.
            githubCalls++;
            const { data } = await octokit.repos.compareCommitsWithBasehead({
              owner: options.owner,
              repo: options.repo,
              basehead: `${options.baseSha}...${sha}`,
              per_page: 1,
            });
            const files = (data.files ?? []).map((file) => ({ filename: file.filename, patch: file.patch }));
            return { files, source: 'api' as const };
          } catch (error) {
            warn(`Incremental review: could not load the diff at ${sha.slice(0, 7)}, reviewing the full PR: ${error}`);
            return undefined;
          }
        })();
        diffs.set(sha, diff);
      }
      return diff;
    },

    stats() {
      return { path: !hasEarlierHead ? 'none' : walked || !before ? 'slow' : 'fast', githubCalls };
    },
  };
}

/**
 * Create the check history for one pull request, shared by incremental
 * review and gate scoping. Requires `pull-requests: read`, `checks: read`,
 * and `contents: read`.
 */
export function createIncrementalBaselineSource(
  octokit: Octokit,
  options: CheckHistoryOptions
): PullRequestCheckHistory {
  const history = createReviewHistory(octokit, options);

  return {
    async baselineFor(externalId, trustedApp) {
      const head = await history.findReviewedHead([baselineKey(externalId, trustedApp)]);
      if (head === 'unreadable') return { reason: 'checks_unreadable', stats: history.stats() };
      if (!head) return { reason: 'no_matching_check', stats: history.stats() };

      const diff = await history.diffAt(head.sha);
      const stats = { ...history.stats(), path: head.path, ...(diff && { diffSource: diff.source }) };
      if (!diff) return { reason: 'diff_unreadable', stats };
      return { baseline: { sha: head.sha, reviewed: buildReviewedHunkIndex(diff.files, head.uncovered) }, stats };
    },

    async lastCoveredSha(marker, trustedApp) {
      if (!marker.startsWith(SCOPE_ID_PREFIX)) return undefined;
      const fingerprint = marker.slice(SCOPE_ID_PREFIX.length);
      const head = await history.findReviewedHead(
        [SCOPE_ID_PREFIX, EXTERNAL_ID_PREFIX].map((prefix) => baselineKey(`${prefix}${fingerprint}`, trustedApp))
      );
      return head && head !== 'unreadable' ? head.sha : undefined;
    },

    changesSince(sha) {
      return fetchPushChanges(octokit, options.owner, options.repo, sha, options.headSha);
    },
  };
}
