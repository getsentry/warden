/**
 * Incremental PR review.
 *
 * A skill check that completes cleanly records a fingerprint of the skill and
 * its effective config in the check run `external_id`. On a later push, Warden
 * finds the newest earlier PR commit with a matching check, rebuilds that
 * commit's PR diff, and skips current hunks whose content was already
 * reviewed there. Hunks match on file path plus hunk body, context lines
 * included, not line numbers, so code a rebase or merge from the base branch
 * only moved is not reviewed again. Only checks written by the GitHub App named in
 * `incrementalApp` count, so look-alike checks from other apps cannot skip review.
 *
 * Every lookup fails open: if the baseline cannot be found or read, the skill
 * reviews the full PR as it would without incremental review.
 *
 * The same check history scopes push-scoped skill gates (the built-in
 * `integrity-review`). A run whose gate saw every hunk changed since the last
 * covered commit records a scope marker, so the next push gates everything
 * since that commit rather than only its own push. Runs that were skipped,
 * cancelled, or failed leave no marker, so their pushes are not lost.
 */

import { createHash } from 'node:crypto';
import type { Octokit } from '@octokit/rest';
import type { ResolvedTrigger } from '../config/loader.js';
import type { SkillDefinition } from '../config/schema.js';
import { parsePatch } from '../diff/index.js';
import type { ExistingComment } from '../output/dedup.js';
import type { FindingObservation, SkippedReason } from '../reporting/outcomes.js';
import type { CarriedHunkRange, FileChange, PullRequestContext, SkillReport } from '../types/index.js';
import type { SkipHunks } from '../sdk/types.js';
import { fetchPushChanges } from '../event/context.js';
import { hashFileTree, SKILL_RESOURCE_DIRECTORIES } from '../skills/resources.js';
import { logger } from '../sentry.js';

const EXTERNAL_ID_PREFIX = 'warden-incremental:v1:';
const SCOPE_ID_PREFIX = 'warden-scope:v1:';

/**
 * Bump to make every PR get one full review again. Do it when a Warden change
 * alters what a review finds for the same skill and config, such as the
 * analysis or verification prompts, bundled plugin hooks, hunk fingerprints,
 * or how baselines are recorded. Releases that do not change review output
 * keep earlier baselines.
 */
const REVIEW_EPOCH = 1;

/** Earlier PR commits searched for a baseline check, newest first. */
const MAX_BASELINE_COMMITS = 10;

/** Heads replaced by force pushes or rebases, searched after the PR commits. */
const MAX_FORCE_PUSHED_HEADS = 5;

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

/** Content fingerprints of reviewed hunks, with a count for repeated identical hunks. */
export type ReviewedHunkIndex = ReadonlyMap<string, number>;

/** Reporting policy that changes what a carried-forward finding means. */
export interface IncrementalPolicy {
  failOn?: string;
  reportOn?: string;
  minConfidence?: string;
  failCheck?: boolean;
  requestChanges?: boolean;
  maxFindings?: number;
}

/** Result of matching the current PR diff against a baseline. */
export interface IncrementalPlan {
  skipHunks: SkipHunks;
  carriedRanges: CarriedHunkRange[];
  /** Hunks in the current PR diff, carried or not. */
  hunkCount: number;
}

/** A baseline commit and the hunks of its PR diff that its run reviewed. */
export interface IncrementalBaseline {
  sha: string;
  reviewed: ReviewedHunkIndex;
}

/** A baseline, or a short code for why there is none. */
export type IncrementalBaselineLookup =
  | { baseline: IncrementalBaseline; reason?: undefined }
  | { baseline?: undefined; reason: NoBaselineReason };

/** Why no baseline was found: no matching check, or a GitHub read failed. */
export type NoBaselineReason = 'no_matching_check' | 'checks_unreadable' | 'diff_unreadable';

/** Looks up baselines for the current pull request. */
export interface IncrementalBaselineSource {
  /**
   * Newest baseline whose check has this `external_id` and was written by
   * `trustedApp`. Other apps can create look-alike checks.
   */
  baselineFor(externalId: string, trustedApp: string): Promise<IncrementalBaselineLookup>;
}

/** Looks up the last commit a push-scoped gate covered on the current pull request. */
export interface GateScopeSource {
  /**
   * Newest earlier PR commit whose check carries this scope marker, or the
   * incremental baseline id for the same skill config, written by
   * `trustedApp`. Undefined when no such run exists or checks cannot be read.
   */
  lastCoveredSha(marker: string, trustedApp: string): Promise<string | undefined>;
  /** Files changed from `sha` to the PR head, or undefined when they cannot be compared. */
  changesSince(sha: string): Promise<PullRequestContext['push']>;
}

/** Check history for one pull request, shared by incremental review and gate scoping. */
export type PullRequestCheckHistory = IncrementalBaselineSource & GateScopeSource;

/** Outcome of one incremental review step for one trigger. */
export type IncrementalOutcome = 'disabled' | 'no_baseline' | 'matched' | 'saved' | 'not_saved';

/** Fields of one incremental review log line. */
export interface IncrementalLogFields {
  trigger: string;
  skill: string;
  outcome: IncrementalOutcome;
  /** Short stable code, such as `no_matching_check` or `file_skipped`. */
  reason?: string;
  baselineSha?: string;
  hunkCount?: number;
  carriedHunkCount?: number;
  /** Files a saved baseline left out because the run did not review them. */
  uncoveredFileCount?: number;
}

/**
 * Log an incremental review outcome to the Action log and to Sentry Logs.
 * Sentry captures only console warnings and errors, so the plain Action line
 * never reaches it; the structured log does, with attributes that let a
 * query count outcomes and reasons per skill.
 */
export function logIncremental(message: string, fields: IncrementalLogFields): void {
  console.log(`Incremental review: ${fields.trigger}: ${message}`);
  logger.info('Incremental review', {
    'warden.trigger.name': fields.trigger,
    'gen_ai.agent.name': fields.skill,
    'warden.incremental.outcome': fields.outcome,
    ...(fields.reason !== undefined && { 'warden.incremental.reason': fields.reason }),
    ...(fields.baselineSha !== undefined && { 'warden.incremental.baseline_sha': fields.baselineSha }),
    ...(fields.hunkCount !== undefined && { 'warden.incremental.hunk_count': fields.hunkCount }),
    ...(fields.carriedHunkCount !== undefined && {
      'warden.incremental.carried_hunk_count': fields.carriedHunkCount,
    }),
    ...(fields.uncoveredFileCount !== undefined && {
      'warden.incremental.uncovered_file_count': fields.uncoveredFileCount,
    }),
  });
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Fingerprint a hunk by path and body. Line numbers in the @@ header are ignored. */
export function hunkFingerprint(filename: string, lines: readonly string[]): string {
  let end = lines.length;
  while (end > 0 && lines[end - 1] === '') end--;
  return sha256(`${filename}\0${lines.slice(0, end).join('\n')}`);
}

/** Index every hunk in a set of file patches, except files the run did not cover. */
export function buildReviewedHunkIndex(
  files: readonly Pick<FileChange, 'filename' | 'patch'>[],
  uncovered: ReadonlySet<string> = new Set()
): ReviewedHunkIndex {
  const index = new Map<string, number>();
  for (const file of files) {
    if (!file.patch || uncovered.has(file.filename)) continue;
    for (const hunk of parsePatch(file.patch)) {
      const key = hunkFingerprint(file.filename, hunk.lines);
      index.set(key, (index.get(key) ?? 0) + 1);
    }
  }
  return index;
}

/**
 * Decide which current hunks were already reviewed.
 * Each baseline hunk covers at most one current hunk with the same content.
 */
export function planIncrementalReview(
  files: readonly Pick<FileChange, 'filename' | 'patch'>[],
  reviewed: ReviewedHunkIndex
): IncrementalPlan {
  const remaining = new Map(reviewed);
  const skipHunks = new Map<string, Set<number>>();
  const carriedRanges: CarriedHunkRange[] = [];
  let hunkCount = 0;

  for (const file of files) {
    if (!file.patch) continue;
    parsePatch(file.patch).forEach((hunk, index) => {
      hunkCount++;
      const key = hunkFingerprint(file.filename, hunk.lines);
      const available = remaining.get(key) ?? 0;
      if (available === 0) return;
      remaining.set(key, available - 1);

      let skipped = skipHunks.get(file.filename);
      if (!skipped) {
        skipped = new Set();
        skipHunks.set(file.filename, skipped);
      }
      skipped.add(index);
      carriedRanges.push({
        path: file.filename,
        startLine: hunk.newStart,
        endLine: hunk.newStart + Math.max(hunk.newCount, 1) - 1,
      });
    });
  }

  return { skipHunks, carriedRanges, hunkCount };
}

/** The skill fields that go into a run fingerprint. */
export type FingerprintSkill = Pick<SkillDefinition, 'name' | 'prompt' | 'rootDir'>;

/**
 * Hash of the files a skill can read while it reviews (`references/` and the
 * like), so editing them starts a new baseline the way editing the prompt
 * does. Null when the skill has no directory.
 */
function skillResourcesHash(rootDir: string | undefined): string | null {
  return rootDir ? hashFileTree(rootDir, SKILL_RESOURCE_DIRECTORIES) : null;
}

/** The pull request fields that scope a run fingerprint. */
export type FingerprintPullRequest = Pick<PullRequestContext, 'number' | 'baseBranch'>;

/**
 * Fingerprint a skill run's config.
 * Any change to the skill prompt or resources, the plugin package, version,
 * or options, `REVIEW_EPOCH`, or settings that affect what gets analyzed or
 * reported yields a new fingerprint, which forces a full review. The Warden
 * version is left out, so a release alone does not reset every PR. The base branch is included because baselines are rebuilt
 * against the current base: after a retarget, an old baseline would describe
 * a diff that was never reviewed. The PR number is included for the same
 * reason: a commit merged in from a stacked PR carries that PR's checks, which
 * reviewed a different diff.
 */
function runFingerprint(
  trigger: ResolvedTrigger,
  skill: FingerprintSkill,
  policy: IncrementalPolicy,
  pr: FingerprintPullRequest
): string {
  const payload = JSON.stringify({
    pr: pr.number,
    epoch: REVIEW_EPOCH,
    base: pr.baseBranch,
    skill: skill.name,
    prompt: sha256(skill.prompt),
    resources: skillResourcesHash(skill.rootDir),
    // Added only for plugins, so existing skill fingerprints stay the same.
    ...(trigger.plugin && { plugin: trigger.plugin }),
    remote: trigger.remote ?? null,
    filters: trigger.filters,
    ignore: trigger.ignore ?? null,
    scan: trigger.scan ?? null,
    // Keeps its pre-rename name, so baselines recorded before the rename stay valid.
    chunking: trigger.slicing ?? null,
    model: trigger.model ?? null,
    auxiliaryModel: trigger.auxiliaryModel ?? null,
    auxiliaryEffort: trigger.auxiliaryEffort ?? null,
    synthesisModel: trigger.synthesisModel ?? null,
    maxContextFiles: trigger.maxContextFiles ?? null,
    runtime: trigger.runtime ?? null,
    effort: trigger.effort ?? null,
    maxTurns: trigger.maxTurns ?? null,
    verifyFindings: trigger.verifyFindings ?? null,
    failOn: policy.failOn ?? null,
    reportOn: policy.reportOn ?? null,
    minConfidence: policy.minConfidence ?? null,
    failCheck: policy.failCheck ?? null,
    requestChanges: policy.requestChanges ?? null,
    maxFindings: policy.maxFindings ?? null,
  });
  return sha256(payload).slice(0, 32);
}

/** Build the check run external_id that marks a run as an incremental baseline. */
export function incrementalExternalId(
  trigger: ResolvedTrigger,
  skill: FingerprintSkill,
  policy: IncrementalPolicy,
  pr: FingerprintPullRequest
): string {
  return `${EXTERNAL_ID_PREFIX}${runFingerprint(trigger, skill, policy, pr)}`;
}

/**
 * Build the check run external_id that marks a run as covering the PR for a
 * push-scoped gate. It shares the fingerprint with the incremental id, so a
 * complete incremental baseline also counts as covered.
 */
export function gateScopeMarker(
  trigger: ResolvedTrigger,
  skill: FingerprintSkill,
  policy: IncrementalPolicy,
  pr: FingerprintPullRequest
): string {
  return `${SCOPE_ID_PREFIX}${runFingerprint(trigger, skill, policy, pr)}`;
}

/**
 * Skip reasons decided by path alone. Paths are part of the hunk fingerprint
 * and ignore config is part of the external_id, so these files stay skipped
 * for as long as a baseline matches.
 */
const PATH_ONLY_SKIPS: ReadonlySet<string> = new Set(['ignored:builtin', 'ignored:user']);

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/** Why a run cannot be reused: a stable `code` for queries and a `message` for people. */
export interface IncompleteReason {
  code:
    | 'run_failed'
    | 'run_stopped'
    | 'hunks_failed'
    | 'extractions_failed'
    | 'file_skipped'
    | 'gate_skipped_hunks'
    | 'uncovered_hunks';
  message: string;
}

/**
 * Why a run did not analyze every hunk its gate passed, or undefined when it
 * did. Failed hunks and files dropped by scan limits were never reviewed.
 * Content-based skips such as generated files also count: the file can stop
 * looking generated later, and nothing would bring its earlier hunks back.
 */
export function gateIncompleteReason(report: SkillReport): IncompleteReason | undefined {
  if (report.error) return { code: 'run_failed', message: 'the run failed' };
  if ((report.failedHunks ?? 0) > 0) {
    return { code: 'hunks_failed', message: `${plural(report.failedHunks ?? 0, 'hunk')} failed to analyze` };
  }
  if ((report.failedExtractions ?? 0) > 0) {
    return {
      code: 'extractions_failed',
      message: `findings could not be read for ${plural(report.failedExtractions ?? 0, 'hunk')}`,
    };
  }
  const skipped = report.skippedFiles?.find((file) => !PATH_ONLY_SKIPS.has(file.reason));
  return skipped
    ? { code: 'file_skipped', message: `${skipped.filename} was skipped (${skipped.reason})` }
    : undefined;
}

/**
 * Why a run cannot be a baseline for the next push, or undefined when it
 * can. On top of `gateIncompleteReason`, hunks a skill gate skipped count:
 * they were never read, and the gate can pass them later when PR-wide
 * context (title, body, manifests) changes. So do hunks a plugin reviewer
 * left out of `covered`.
 */
export function incompleteReason(report: SkillReport): IncompleteReason | undefined {
  const gateReason = gateIncompleteReason(report);
  if (gateReason) return gateReason;
  const gateSkipped = report.hunkGate?.skippedHunks ?? 0;
  if (gateSkipped > 0) {
    return { code: 'gate_skipped_hunks', message: `the skill gate skipped ${plural(gateSkipped, 'hunk')}` };
  }
  const uncovered = report.plugin?.uncoveredHunks ?? 0;
  if (uncovered > 0) {
    return { code: 'uncovered_hunks', message: `the reviewer left ${plural(uncovered, 'hunk')} out of covered` };
  }
  return undefined;
}

/**
 * Files a run did not fully review, or undefined when the gap cannot be tied
 * to files. Content-based file skips and failed hunks name their file, so the
 * rest of the run can still be a baseline: the next push reviews those files
 * again and carries the others. A failed run, skill gate skips, and hunks a
 * plugin left out of `covered` carry no file, so they leave no baseline.
 */
export function uncoveredFiles(report: SkillReport): string[] | undefined {
  if (report.error) return undefined;
  if ((report.hunkGate?.skippedHunks ?? 0) > 0 || (report.plugin?.uncoveredHunks ?? 0) > 0) return undefined;
  const failures = report.hunkFailures ?? [];
  if (failures.length < (report.failedHunks ?? 0) + (report.failedExtractions ?? 0)) return undefined;
  const files = new Set(failures.map((failure) => failure.filename));
  for (const file of report.skippedFiles ?? []) {
    if (!PATH_ONLY_SKIPS.has(file.reason)) files.add(file.filename);
  }
  return [...files].sort();
}

/** Whether a run analyzed every hunk its gate passed. See `gateIncompleteReason`. */
export function gateCoveredEverything(report: SkillReport): boolean {
  return gateIncompleteReason(report) === undefined;
}

/**
 * Return the external_id to record on a skill check, or undefined when the
 * run must not be reused. A complete incremental baseline wins, since it also
 * counts as gate coverage; otherwise a complete gate scope is recorded.
 * Report mode only sees the replayed report, so completeness is decided in
 * analyze mode and stored on `incremental` and `gateScope`.
 */
export function baselineExternalId(report: SkillReport): string | undefined {
  if (report.incremental?.complete) return report.incremental.externalId;
  return report.gateScope?.complete ? report.gateScope.marker : undefined;
}

/** Skip reasons that leave a finding on the check only, never on the PR. */
const UNDELIVERED_SKIPS: ReadonlySet<SkippedReason> = new Set([
  'max_findings',
  'no_inline_location',
  'pull_request_changed',
  'review_not_posted',
]);

function undelivered(o: FindingObservation): boolean {
  return o.outcome === 'failed' || (o.outcome === 'skipped' && UNDELIVERED_SKIPS.has(o.skippedReason));
}

/**
 * Whether every reportable finding from one trigger reached the PR, either as
 * a new comment or as a match on an existing one. Skipped hunks are never
 * re-reported, so a run whose findings did not reach the PR is not a baseline.
 */
export function feedbackDelivered(observations: readonly FindingObservation[]): boolean {
  return !observations.some(undelivered);
}

/**
 * Files holding a finding that did not reach the PR, or undefined when such a
 * finding has no file. Leaving those files out of the baseline makes the next
 * push review them again, so the finding is found and posted again.
 */
export function undeliveredFiles(observations: readonly FindingObservation[]): string[] | undefined {
  const files = new Set<string>();
  for (const o of observations.filter(undelivered)) {
    const path = o.finding.location?.path;
    if (!path) return undefined;
    files.add(path);
  }
  return [...files];
}

const UNCOVERED_MARKER = /<!-- warden-incremental-uncovered:([A-Za-z0-9+/=]*) -->/;

/** GitHub caps check run output text at 65535 characters. */
const MAX_CHECK_TEXT = 65_000;

/**
 * Append the files a baseline did not cover to a check's output text, as a
 * hidden marker the next push reads back. Returns undefined when the marker
 * does not fit, so the caller records no baseline rather than a wrong one.
 */
export function withUncoveredMarker(text: string | null | undefined, files: readonly string[]): string | undefined {
  const marker = `<!-- warden-incremental-uncovered:${Buffer.from(JSON.stringify(files)).toString('base64')} -->`;
  const next = text ? `${text.replace(UNCOVERED_MARKER, '').trimEnd()}\n\n${marker}` : marker;
  return next.length <= MAX_CHECK_TEXT ? next : undefined;
}

/**
 * Files a baseline check did not cover, read from its output text. Empty when
 * the check has no marker. Undefined when the marker cannot be read, so the
 * check is not used as a baseline.
 */
export function readUncoveredMarker(text: string | null | undefined): Set<string> | undefined {
  const match = text ? UNCOVERED_MARKER.exec(text) : null;
  if (!match) return new Set();
  try {
    const files: unknown = JSON.parse(Buffer.from(match[1] ?? '', 'base64').toString('utf8'));
    if (!Array.isArray(files) || !files.every((file) => typeof file === 'string')) return undefined;
    return new Set(files);
  } catch {
    return undefined;
  }
}

/** A carried hunk range tagged with the skill that skipped it. */
export type SkillCarriedRange = CarriedHunkRange & { skill: string };

/** Carried ranges from all reports, tagged with the skill that carried them. */
export function collectCarriedRanges(reports: readonly SkillReport[]): SkillCarriedRange[] {
  return reports.flatMap((report) =>
    (report.incremental?.carriedRanges ?? []).map((range) => ({ ...range, skill: report.skill }))
  );
}

/**
 * Whether a comment sits on a hunk its skill carried forward without re-review.
 * Carried ranges are in current-diff lines, so GitHub's current line is used
 * when present: it follows the hunk when a rebase or base merge shifts it,
 * while the Warden marker keeps the line the finding was first posted on and
 * could land inside an unrelated carried hunk. The marker line is only a
 * fallback when GitHub gives no current line. An outdated comment has no
 * current line and its marker line may predate a shift, so it counts as
 * carried whenever its skill carried any hunk in the same file. Keeping such
 * a comment open is safe; resolving it could hide a finding nobody re-checked.
 */
export function isOnCarriedHunk(
  comment: Pick<ExistingComment, 'path' | 'line' | 'currentLine' | 'isOutdated' | 'skills'>,
  ranges: readonly SkillCarriedRange[]
): boolean {
  const line = comment.currentLine ?? comment.line;
  return ranges.some(
    (range) =>
      range.path === comment.path &&
      (comment.isOutdated || (line >= range.startLine && line <= range.endLine)) &&
      (!comment.skills?.length || comment.skills.includes(range.skill))
  );
}

/**
 * Whether an unresolved Warden comment sits on a carried hunk. Its finding
 * was not re-checked, so the run cannot prove a blocking review is clear.
 * `undefined` comments means the fetch failed or was skipped; with any
 * carried range that counts as open, since an unknown state is not proof.
 */
export function hasOpenCarriedComment(
  comments: readonly ExistingComment[] | undefined,
  ranges: readonly SkillCarriedRange[]
): boolean {
  if (ranges.length === 0) return false;
  if (comments === undefined) return true;
  return comments.some((c) => c.isWarden && !c.isResolved && isOnCarriedHunk(c, ranges));
}

/** Baselines are keyed by check id and the app that wrote the check. */
function baselineKey(externalId: string, app: string): string {
  return `${app}\n${externalId}`;
}

/** A marked check on an earlier PR commit; lower `rank` is newer. */
interface MarkedCommit {
  sha: string;
  rank: number;
  /** Files the run behind the check did not review. */
  uncovered: ReadonlySet<string>;
}

interface BaselineSourceOptions {
  owner: string;
  repo: string;
  pullNumber: number;
  headSha: string;
  baseSha: string;
  warn?: (message: string) => void;
}

/**
 * Create a check history source for one pull request. Commit and check
 * lookups run once per action run and are shared across skills.
 * Requires `pull-requests: read`, `checks: read`, and `contents: read`.
 */
export function createIncrementalBaselineSource(
  octokit: Octokit,
  options: BaselineSourceOptions
): PullRequestCheckHistory {
  const warn = options.warn ?? ((message: string) => console.warn(message));
  let baselineShas: Promise<Map<string, MarkedCommit> | undefined> | undefined;
  const diffs = new Map<string, Promise<Pick<FileChange, 'filename' | 'patch'>[] | undefined>>();

  /** Heads replaced by force pushes, newest first. Empty when the timeline cannot be read. */
  const findForcePushedHeads = async (): Promise<string[]> => {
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
  };

  /** Marked checks by key, or undefined when the checks could not be read. */
  const findBaselineShas = async (): Promise<Map<string, MarkedCommit> | undefined> => {
    const found = new Map<string, MarkedCommit>();
    try {
      const commits = await octokit.paginate(octokit.pulls.listCommits, {
        owner: options.owner,
        repo: options.repo,
        pull_number: options.pullNumber,
        per_page: 100,
      });
      const prCommits = commits
        .map((commit) => commit.sha)
        .filter((sha) => sha !== options.headSha)
        .reverse()
        .slice(0, MAX_BASELINE_COMMITS);
      // A force push or rebase drops earlier heads from the PR's commits, but
      // GitHub keeps their checks. Without them every rebase starts over.
      const forcePushed = (await findForcePushedHeads()).filter(
        (sha) => sha !== options.headSha && !prCommits.includes(sha)
      );
      const candidates = [
        ...prCommits.map((sha) => ({ sha, forcePushed: false })),
        ...forcePushed.map((sha) => ({ sha, forcePushed: true })),
      ];

      for (const [rank, { sha, forcePushed: dropped }] of candidates.entries()) {
        let data;
        try {
          ({ data } = await octokit.checks.listForRef({
            owner: options.owner,
            repo: options.repo,
            ref: sha,
            filter: 'latest',
            per_page: 100,
          }));
        } catch (error) {
          // A dropped head can be garbage collected. Skipping it only loses a baseline.
          if (!dropped) throw error;
          continue;
        }
        for (const check of data.check_runs) {
          const id = check.external_id;
          const app = check.app?.slug;
          if (!(id?.startsWith(EXTERNAL_ID_PREFIX) || id?.startsWith(SCOPE_ID_PREFIX)) || !app) continue;
          const key = baselineKey(id, app);
          if (found.has(key)) continue;
          if (!check.name.startsWith('warden: ') || check.status !== 'completed') continue;
          if (check.conclusion !== 'success' && check.conclusion !== 'neutral') continue;
          const uncovered = readUncoveredMarker(check.output?.text);
          if (!uncovered) continue;
          found.set(key, { sha, rank, uncovered });
        }
      }
    } catch (error) {
      warn(`Incremental review: could not read earlier Warden checks, reviewing the full PR: ${error}`);
      return undefined;
    }
    return found;
  };

  const loadDiff = async (sha: string): Promise<Pick<FileChange, 'filename' | 'patch'>[] | undefined> => {
    try {
      // Three-dot compare yields the PR diff as it stood at `sha`. Files are
      // returned with the first page; per_page only limits the commit list.
      const { data } = await octokit.repos.compareCommitsWithBasehead({
        owner: options.owner,
        repo: options.repo,
        basehead: `${options.baseSha}...${sha}`,
        per_page: 1,
      });
      return (data.files ?? []).map((file) => ({ filename: file.filename, patch: file.patch }));
    } catch (error) {
      warn(`Incremental review: could not load the diff at ${sha.slice(0, 7)}, reviewing the full PR: ${error}`);
      return undefined;
    }
  };

  return {
    async baselineFor(externalId, trustedApp) {
      baselineShas ??= findBaselineShas();
      const found = await baselineShas;
      if (!found) return { reason: 'checks_unreadable' };
      const marked = found.get(baselineKey(externalId, trustedApp));
      if (!marked) return { reason: 'no_matching_check' };

      let diff = diffs.get(marked.sha);
      if (!diff) {
        diff = loadDiff(marked.sha);
        diffs.set(marked.sha, diff);
      }
      const files = await diff;
      if (!files) return { reason: 'diff_unreadable' };
      return { baseline: { sha: marked.sha, reviewed: buildReviewedHunkIndex(files, marked.uncovered) } };
    },

    async lastCoveredSha(marker, trustedApp) {
      if (!marker.startsWith(SCOPE_ID_PREFIX)) return undefined;
      baselineShas ??= findBaselineShas();
      const found = await baselineShas;
      if (!found) return undefined;
      const fingerprint = marker.slice(SCOPE_ID_PREFIX.length);
      const matches = [SCOPE_ID_PREFIX, EXTERNAL_ID_PREFIX]
        .map((prefix) => found.get(baselineKey(`${prefix}${fingerprint}`, trustedApp)))
        .filter((match): match is MarkedCommit => match !== undefined);
      matches.sort((a, b) => a.rank - b.rank);
      return matches[0]?.sha;
    },

    changesSince(sha) {
      return fetchPushChanges(octokit, options.owner, options.repo, sha, options.headSha);
    },
  };
}
