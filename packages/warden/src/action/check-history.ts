/**
 * Check history for incremental review: where earlier Warden runs on a pull
 * request left their marked checks, and what the PR diff looked like there.
 *
 * Lookups go cheapest first. On a push, the head the push replaced is almost
 * always the last reviewed one, so one check list on it usually finds the
 * baseline (`fast`). Only a miss walks the PR's earlier commits and
 * force-pushed heads (`slow`). The baseline's PR diff comes from local git
 * when that gives the same diff GitHub would, and from the compare API
 * otherwise.
 *
 * Each check records the base SHA its run's diff was taken against, and the
 * baseline diff is rebuilt against that base, not the current one. A base
 * branch that moved or was force-pushed (under a stacked PR, for example)
 * can bring changes into the PR diff that the earlier run never saw.
 *
 * Only checks the trusted GitHub App wrote count. Any workflow on the PR can
 * write to the Actions cache, but only that app can write its own checks.
 */

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import type { Octokit } from '@octokit/rest';
import { fetchPushChanges, headBlobOf } from '../event/context.js';
import type { FileChange } from '../types/index.js';
import { GIT_NON_INTERACTIVE_ENV } from '../utils/exec.js';
import {
  buildReviewedFileIndex,
  EXTERNAL_ID_PREFIX,
  parseRecordedCheckId,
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

/** Check list pages read per commit. Busy repos put 60 to 90 checks on a head. */
const MAX_CHECK_PAGES = 5;
const CHECKS_PER_PAGE = 100;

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
export type DiffFiles = Pick<FileChange, 'filename' | 'patch' | 'headBlob'>[];

/** An earlier head with a marked check under one of the requested keys. */
interface ReviewedHead {
  sha: string;
  /** Base SHA the run's PR diff was taken against. */
  baseSha: string;
  /** Files the run behind the check did not review. */
  uncovered: ReadonlySet<string>;
  path: Exclude<BaselineLookupPath, 'none'>;
}

interface MarkedCheck {
  baseSha: string;
  uncovered: ReadonlySet<string>;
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
  /**
   * Where git fetches from. Defaults to the repository on `GITHUB_SERVER_URL`,
   * not the checkout's `origin`, which a workflow step can repoint.
   */
  remoteUrl?: string;
  warn?: (message: string) => void;
}

const execFileAsync = promisify(execFile);

/**
 * Run git non-interactively in `cwd`. Output and time are capped, so a huge
 * diff or a hung fetch fails over to the compare API.
 */
export function createGitRunner(
  cwd: string,
  limits: { timeoutMs?: number; maxBuffer?: number } = {}
): GitRunner {
  return async (args) => {
    const { stdout } = await execFileAsync('git', [...args], {
      cwd,
      env: { ...process.env, ...GIT_NON_INTERACTIVE_ENV },
      timeout: limits.timeoutMs ?? 120_000,
      maxBuffer: limits.maxBuffer ?? 64 * 1024 * 1024,
      encoding: 'utf-8',
    });
    return stdout;
  };
}

/**
 * The `before` SHA of a `pull_request` event payload at `eventPath`, or
 * undefined when the file is missing, unreadable, or holds no full SHA.
 */
export function readEventBeforeSha(eventPath: string | undefined): string | undefined {
  if (!eventPath) return undefined;
  try {
    const before: unknown = JSON.parse(readFileSync(eventPath, 'utf-8')).before;
    if (typeof before !== 'string' || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(before)) return undefined;
    // An all-zero SHA means there was no earlier head.
    return /^0+$/.test(before) ? undefined : before;
  } catch {
    return undefined;
  }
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
 * than matched under a wrong name. So are binaries, submodules, and mode-only
 * changes, which have no hunks.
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
    // `--full-index` gives full blob ids. A deleted file's new side is all zeros.
    const blob = body.slice(0, firstHunk).find((line) => line.startsWith('index '))?.match(/^index [0-9a-f]+\.\.([0-9a-f]+)/)?.[1];
    const headBlob = newPath === '/dev/null' ? null : blob && !/^0+$/.test(blob) ? blob : undefined;
    files.push({ filename: path.slice(2), patch, headBlob });
  }
  return files;
}

/**
 * `git diff` flags that give GitHub's file list and hunk shapes whatever the
 * runner's git config says. GitHub joins hunks one line apart.
 */
const DIFF_ARGS = [
  '-c', 'core.quotePath=false',
  '-c', 'diff.renameLimit=1000',
  '-c', 'diff.suppressBlankEmpty=false',
  'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-relative',
  '--src-prefix=a/', '--dst-prefix=b/', '--find-renames', '--unified=3', '--inter-hunk-context=1',
  '--diff-algorithm=myers', '--indent-heuristic', '--full-index',
];

/** Local git cannot rebuild this diff exactly; the message is the reason code. The compare API is used instead. */
class GitSkip extends Error {}

interface GitState {
  /** `full`, `shallow` (one commit deep, like actions/checkout), or `deep-shallow`. */
  checkout?: Promise<'full' | 'shallow' | 'deep-shallow'>;
  /** Merge bases fetched earlier in the run. They are base commits, not PR commits. */
  fetchedBases: Set<string>;
}

/**
 * The PR diff at `head.sha` from local git, taken against the merge base of
 * `head.sha` and the base `head.baseSha` its run reviewed against.
 *
 * A full clone fetches both and asks git for the merge base. A depth-1
 * checkout has no history to ask, so it fetches only the PR's own commits
 * (`--shallow-exclude` of the base branch) and reads the merge base off
 * their parents. That is exact only when the base branch still points at
 * `head.baseSha`, so it checks the remote branch before and after the
 * fetch. Deeper shallow checkouts are left alone: `--shallow-exclude` would
 * cut their history, which later steps and skills read.
 */
async function gitDiffAt(
  git: GitRunner,
  head: { sha: string; baseSha: string },
  options: Pick<CheckHistoryOptions, 'baseBranch' | 'baseSha'> & { remoteUrl: string },
  state: GitState
): Promise<DiffFiles> {
  state.checkout ??= (async () => {
    if ((await git(['rev-parse', '--is-shallow-repository'])).trim() !== 'true') return 'full';
    return (await git(['rev-list', '--count', 'HEAD'])).trim() === '1' ? 'shallow' : 'deep-shallow';
  })();
  const checkout = await state.checkout;
  const { sha, baseSha } = head;
  const remote = options.remoteUrl;
  let mergeBase: string;

  if (checkout === 'deep-shallow') throw new GitSkip('git_shallow_history');
  if (checkout === 'full') {
    await git(['fetch', '--no-tags', '--quiet', remote, sha, baseSha]);
    const bases = lines(await git(['merge-base', '--all', baseSha, sha]));
    if (bases.length !== 1) throw new GitSkip('git_ambiguous_merge_base');
    [mergeBase] = bases as [string];
  } else {
    if (baseSha !== options.baseSha) throw new GitSkip('git_base_moved');
    const ref = `refs/heads/${options.baseBranch}`;
    const remoteTip = async () => lines(await git(['ls-remote', remote, ref]))[0]?.split(/\s+/)[0];
    if ((await remoteTip()) !== baseSha) throw new GitSkip('git_base_moved');
    await git(['fetch', '--no-tags', '--quiet', `--shallow-exclude=${ref}`, remote, sha]);
    if ((await remoteTip()) !== baseSha) throw new GitSkip('git_base_moved');
    const exclude = [...state.fetchedBases].map((base) => `^${base}`);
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
    // A merge from the base branch leaves two; the API knows the answer.
    if (outside.size !== 1) throw new GitSkip('git_ambiguous_merge_base');
    [mergeBase] = [...outside] as [string];
    if (!state.fetchedBases.has(mergeBase)) {
      await git(['fetch', '--no-tags', '--quiet', '--depth=1', remote, mergeBase]);
      state.fetchedBases.add(mergeBase);
    }
  }

  const diff = await git([...DIFF_ARGS, mergeBase, sha]);
  // Count every file section, including the binary and hunkless ones the
  // parser drops: GitHub's cap counts them too.
  if ((diff.match(/^diff --git /gm)?.length ?? 0) > MAX_DIFF_FILES) throw new GitSkip('git_too_many_files');
  return parseGitDiff(diff);
}

/**
 * Create the check history for one pull request, shared by incremental
 * review and gate scoping. Check lists, diffs, and merge bases are cached
 * per SHA, so skills that share a run share its GitHub calls. Requires
 * `pull-requests: read`, `checks: read`, and `contents: read`.
 */
export function createIncrementalBaselineSource(
  octokit: Octokit,
  options: CheckHistoryOptions
): PullRequestCheckHistory {
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const remoteUrl = options.remoteUrl
    ?? `${process.env['GITHUB_SERVER_URL'] ?? 'https://github.com'}/${options.owner}/${options.repo}.git`;
  let githubCalls = 0;
  let walked = false;
  const fallbacks = new Set<string>();
  const gitState: GitState = { fetchedBases: new Set() };
  // Fetches in one checkout share its shallow file, so git runs one diff at a time.
  let gitQueue: Promise<unknown> = Promise.resolve();
  const checks = new Map<string, Promise<Map<string, MarkedCheck>>>();
  const diffs = new Map<string, Promise<{ files: DiffFiles; source: 'git' | 'api' } | undefined>>();
  const mergeBases = new Map<string, Promise<string | undefined>>();
  let prCommits: Promise<string[]> | undefined;
  let forcePushed: Promise<string[]> | undefined;

  const fallBack = (reason: string, detail: string) => {
    fallbacks.add(reason);
    warn(`Incremental review: ${detail}`);
  };

  /** Marked checks on `sha` by key. Rejects when GitHub cannot list them. */
  const checksOn = (sha: string): Promise<Map<string, MarkedCheck>> => {
    let found = checks.get(sha);
    if (!found) {
      found = (async () => {
        const marked = new Map<string, MarkedCheck>();
        for (let page = 1, seen = 0; page <= MAX_CHECK_PAGES; page++) {
          githubCalls++;
          const { data } = await octokit.checks.listForRef({
            owner: options.owner,
            repo: options.repo,
            ref: sha,
            filter: 'latest',
            per_page: CHECKS_PER_PAGE,
            page,
          });
          for (const check of data.check_runs) {
            const recorded = check.external_id ? parseRecordedCheckId(check.external_id) : undefined;
            const app = check.app?.slug;
            if (!recorded || !app) continue;
            const { id, baseSha } = recorded;
            if (!(id.startsWith(EXTERNAL_ID_PREFIX) || id.startsWith(SCOPE_ID_PREFIX))) continue;
            if (!check.name.startsWith('warden: ') || check.status !== 'completed') continue;
            if (check.conclusion !== 'success' && check.conclusion !== 'neutral') continue;
            const uncovered = readUncoveredMarker(check.output?.text);
            if (uncovered && !marked.has(baselineKey(id, app))) marked.set(baselineKey(id, app), { baseSha, uncovered });
          }
          seen += data.check_runs.length;
          if (data.check_runs.length < CHECKS_PER_PAGE || seen >= (data.total_count ?? 0)) break;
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
        fallBack('force_pushes_unreadable', `could not read force pushes, searching PR commits only: ${error}`);
        return [];
      }
    })();
    return forcePushed;
  };

  /** Merge base of `base` and `sha` per GitHub, or undefined when it cannot be compared. */
  const mergeBase = (base: string, sha: string): Promise<string | undefined> => {
    const key = `${base}...${sha}`;
    let pending = mergeBases.get(key);
    if (!pending) {
      githubCalls++;
      pending = octokit.repos
        .compareCommitsWithBasehead({ owner: options.owner, repo: options.repo, basehead: key, per_page: 1 })
        .then(({ data }) => data.merge_base_commit?.sha)
        .catch(() => undefined);
      mergeBases.set(key, pending);
    }
    return pending;
  };

  const hasEarlierHead = options.action !== 'opened';
  const before = options.beforeSha && options.beforeSha !== options.headSha ? options.beforeSha : undefined;

  const pick = (
    sha: string,
    marked: Map<string, MarkedCheck>,
    keys: readonly string[],
    path: ReviewedHead['path'],
    completeOnly: boolean
  ) => {
    for (const key of keys) {
      const check = marked.get(key);
      if (check && !(completeOnly && check.uncovered.size > 0)) return { sha, ...check, path };
    }
    return undefined;
  };

  /**
   * Newest earlier head with a marked check under any of `keys`, undefined
   * when there is none, or `unreadable` when GitHub could not list checks.
   * With `completeOnly`, checks that left files uncovered do not count.
   */
  const findReviewedHead = async (
    keys: readonly string[],
    completeOnly = false
  ): Promise<ReviewedHead | 'unreadable' | undefined> => {
    // A newly opened PR has no earlier run, and its checks carry its number.
    if (!hasEarlierHead) return undefined;

    if (before) {
      try {
        const hit = pick(before, await checksOn(before), keys, 'fast', completeOnly);
        if (hit) return hit;
      } catch (error) {
        // A replaced head can be garbage collected. The slow path still has the PR commits.
        fallBack('before_unreadable', `could not read checks on ${before.slice(0, 7)}, searching PR commits: ${error}`);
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
        const hit = pick(sha, await checksOn(sha), keys, 'slow', completeOnly);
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
        const hit = pick(sha, await checksOn(sha), keys, 'slow', completeOnly);
        if (hit) return hit;
      } catch (error) {
        // A dropped head can be garbage collected. Skipping it only loses a baseline.
        fallBack('force_pushed_head_gone', `skipping force-pushed head ${sha.slice(0, 7)}: ${error}`);
      }
    }
    return undefined;
  };

  /** The PR diff as `head.sha`'s run reviewed it, or undefined when it cannot be rebuilt. */
  const diffAt = (head: { sha: string; baseSha: string }) => {
    const key = `${head.baseSha}...${head.sha}`;
    let diff = diffs.get(key);
    if (!diff) {
      diff = (async () => {
        if (options.git) {
          const git = options.git;
          const run = gitQueue.then(() => gitDiffAt(git, head, { ...options, remoteUrl }, gitState));
          gitQueue = run.catch(() => undefined);
          try {
            return { files: await run, source: 'git' as const };
          } catch (error) {
            if (error instanceof GitSkip) {
              fallbacks.add(error.message);
            } else {
              // No fetch access, a timeout, or output over the cap. The compare API still works.
              fallBack('git_failed', `git could not rebuild the diff at ${head.sha.slice(0, 7)}, using the compare API: ${error}`);
            }
          }
        }
        try {
          // Three-dot compare yields the PR diff as it stood at `sha` against
          // the base its run reviewed. Files are returned with the first page;
          // per_page only limits the commit list.
          githubCalls++;
          const { data } = await octokit.repos.compareCommitsWithBasehead({
            owner: options.owner,
            repo: options.repo,
            basehead: key,
            per_page: 1,
          });
          const files = (data.files ?? []).map((file) => ({ filename: file.filename, patch: file.patch, headBlob: headBlobOf(file) }));
          return { files, source: 'api' as const };
        } catch (error) {
          warn(`Incremental review: could not load the diff at ${head.sha.slice(0, 7)}, reviewing the full PR: ${error}`);
          return undefined;
        }
      })();
      diffs.set(key, diff);
    }
    return diff;
  };

  const stats = (): BaselineLookupStats => ({
    path: !hasEarlierHead ? 'none' : walked || !before ? 'slow' : 'fast',
    githubCalls,
    ...(fallbacks.size > 0 && { fallbacks: [...fallbacks] }),
  });

  return {
    async baselineFor(externalId, trustedApp) {
      const head = await findReviewedHead([baselineKey(externalId, trustedApp)]);
      if (head === 'unreadable') return { reason: 'checks_unreadable', stats: stats() };
      if (!head) return { reason: 'no_matching_check', stats: stats() };

      const diff = await diffAt(head);
      const lookupStats = { ...stats(), path: head.path, ...(diff && { diffSource: diff.source }) };
      if (!diff) return { reason: 'diff_unreadable', stats: lookupStats };
      return { baseline: { sha: head.sha, reviewed: buildReviewedFileIndex(diff.files, head.uncovered) }, stats: lookupStats };
    },

    async lastCoveredSha(marker, trustedApp) {
      if (!marker.startsWith(SCOPE_ID_PREFIX)) return undefined;
      const fingerprint = marker.slice(SCOPE_ID_PREFIX.length);
      // A partial baseline left files unreviewed, and the gate would only
      // see them again if a later push touched them.
      const head = await findReviewedHead(
        [SCOPE_ID_PREFIX, EXTERNAL_ID_PREFIX].map((prefix) => baselineKey(`${prefix}${fingerprint}`, trustedApp)),
        true
      );
      if (!head || head === 'unreadable') return undefined;
      // The gate only sees changes since the covered head, so anything that
      // entered the PR diff through its base would go unseen. That is safe
      // only when the PR diff still starts where the covered run's did.
      const [then, now] = await Promise.all([
        mergeBase(head.baseSha, head.sha),
        mergeBase(options.baseSha, options.headSha),
      ]);
      if (then && then === now) return head.sha;
      fallBack(
        'merge_base_moved',
        `the PR's merge base moved since ${head.sha.slice(0, 7)} was covered, gating the full PR`
      );
      return undefined;
    },

    changesSince(sha) {
      githubCalls++;
      return fetchPushChanges(octokit, options.owner, options.repo, sha, options.headSha);
    },
  };
}
