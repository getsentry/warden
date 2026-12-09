/**
 * Incremental PR review.
 *
 * A skill check that completes cleanly records a fingerprint of the skill and
 * its effective config in the check run `external_id`. On a later push, Warden
 * finds the newest earlier head with a matching check, rebuilds that head's PR
 * diff, and skips the hunks of files whose whole change was already reviewed
 * there. `check-history.ts` does the lookup, cheapest first. A file matches
 * only when its path, its content at the head, and its patch are all the
 * same (see `fileFingerprint`), so a file is reviewed again whenever
 * anything the reviewer is shown from it changed, including a base branch
 * change a rebase brought in. Only checks written by the GitHub App named in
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
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ResolvedTrigger } from '../config/loader.js';
import type { SkillDefinition } from '../config/schema.js';
import { parsePatch } from '../diff/index.js';
import type { ExistingComment } from '../output/dedup.js';
import type { FindingObservation, SkippedReason } from '../reporting/outcomes.js';
import type { CarriedHunkRange, FileChange, PullRequestContext, SkillReport } from '../types/index.js';
import type { SkipHunks } from '../sdk/types.js';
import { hashFileTree, SKILL_RESOURCE_DIRECTORIES } from '../skills/resources.js';
import { REVIEW_SOURCES_HASH } from './review-sources.js';
import { logger } from '../sentry.js';

/** Prefix of the check `external_id` that marks a run as an incremental baseline. */
export const EXTERNAL_ID_PREFIX = 'warden-incremental:v1:';
/** Prefix of the check `external_id` that marks a run's gate as covering its push. */
export const SCOPE_ID_PREFIX = 'warden-scope:v1:';

/**
 * GitHub Apps that cannot vouch for a review: any workflow on the PR,
 * including one its author adds, can write checks as them.
 */
const UNTRUSTABLE_APPS: ReadonlySet<string> = new Set(['github-actions']);

/** Whether checks from `app` can mark hunks as reviewed. */
export function isTrustableApp(app: string): boolean {
  return !UNTRUSTABLE_APPS.has(app);
}

/**
 * The `external_id` a run writes on its check: its fingerprint id plus the
 * base SHA its PR diff was taken against. The fingerprint has only the base
 * branch name, and that branch can move or be force-pushed (a stacked PR's
 * base, for example), so a later run must rebuild the baseline's diff
 * against the base it was reviewed against, not the current one.
 */
export function recordedCheckId(id: string, baseSha: string): string {
  return `${id}@${baseSha}`;
}

/** Split a recorded check id. Ids without a base SHA are not baselines. */
export function parseRecordedCheckId(raw: string): { id: string; baseSha: string } | undefined {
  const at = raw.lastIndexOf('@');
  if (at <= 0 || at === raw.length - 1) return undefined;
  return { id: raw.slice(0, at), baseSha: raw.slice(at + 1) };
}

/**
 * Bump to make every PR get one full review again. Changes under
 * `REVIEW_SOURCE_PATHS` (prompts, analysis, verification, built-in ignore
 * lists, runtime defaults, bundled plugins) already do that through
 * `REVIEW_SOURCES_HASH`. Bump this for review changes outside them, such as
 * how hunks are fingerprinted or baselines are recorded.
 */
const REVIEW_EPOCH = 2;

/** Fingerprints of files whose whole PR change a run reviewed. See `fileFingerprint`. */
export type ReviewedFileIndex = ReadonlyMap<string, number>;

/** Pull request label that makes every skill review the whole PR while the label is on. */
export const FULL_REVIEW_LABEL = 'warden: full-review';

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

/** A baseline commit and the files of its PR diff that its run reviewed. */
export interface IncrementalBaseline {
  sha: string;
  reviewed: ReviewedFileIndex;
}

/** A baseline, or a short code for why there is none. */
export type IncrementalBaselineLookup = (
  | { baseline: IncrementalBaseline; reason?: undefined }
  | { baseline?: undefined; reason: NoBaselineReason }
) & { stats?: BaselineLookupStats };

/**
 * How a baseline lookup ran. `fast` found it on the head the push replaced,
 * `slow` walked the PR's earlier commits and force-pushed heads, and `none`
 * means the run had no earlier head to look at.
 */
export type BaselineLookupPath = 'fast' | 'slow' | 'none';

/** Cost of a baseline lookup, for the incremental review log line. */
export interface BaselineLookupStats {
  path: BaselineLookupPath;
  /**
   * GitHub API calls the run's check history has made so far. Lookups share
   * one history per run, so the largest value in a run is its total.
   */
  githubCalls: number;
  /** How the baseline's PR diff was rebuilt: local `git`, or the compare `api`. */
  diffSource?: 'git' | 'api';
  /** Why a cheaper step was passed over, such as `git_base_moved` or `before_unreadable`. */
  fallbacks?: string[];
}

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
  lookupPath?: BaselineLookupPath;
  githubCalls?: number;
  diffSource?: 'git' | 'api';
  fallbacks?: readonly string[];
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
    ...(fields.lookupPath !== undefined && { 'warden.incremental.lookup_path': fields.lookupPath }),
    ...(fields.githubCalls !== undefined && { 'warden.incremental.github_calls': fields.githubCalls }),
    ...(fields.diffSource !== undefined && { 'warden.incremental.diff_source': fields.diffSource }),
    ...(fields.fallbacks !== undefined && fields.fallbacks.length > 0 && { 'warden.incremental.fallbacks': fields.fallbacks.join(',') }),
  });
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** A hunk header with the function name git or GitHub appends removed. */
const HUNK_HEADER_SUFFIX = /^(@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@).*$/gm;

/**
 * Fingerprint one file's whole PR change: its path, its blob at the PR head
 * (`null` when the PR deletes it), and its patch. The head blob fixes every
 * line the reviewer can be shown from the file, including the context window
 * around each hunk and code the hunk moved away from; with it, the patch
 * fixes the base side too. Undefined when the file has no patch or its head
 * blob is unknown, so it cannot be matched.
 *
 * Hunk headers keep their line numbers but drop the function name after
 * them, which git and GitHub do not always agree on and which the blob
 * already fixes.
 */
export function fileFingerprint(file: Pick<FileChange, 'filename' | 'patch' | 'headBlob'>): string | undefined {
  if (!file.patch || file.headBlob === undefined) return undefined;
  const patch = file.patch.replace(HUNK_HEADER_SUFFIX, '$1').replace(/\n+$/, '');
  return sha256(`${file.filename}\0${file.headBlob ?? 'deleted'}\0${patch}`);
}

/** Index the files of a PR diff a run reviewed, leaving out files it did not cover. */
export function buildReviewedFileIndex(
  files: readonly Pick<FileChange, 'filename' | 'patch' | 'headBlob'>[],
  uncovered: ReadonlySet<string> = new Set()
): ReviewedFileIndex {
  const index = new Map<string, number>();
  for (const file of files) {
    if (uncovered.has(file.filename)) continue;
    const key = fileFingerprint(file);
    if (key) index.set(key, (index.get(key) ?? 0) + 1);
  }
  return index;
}

/**
 * Decide which current hunks were already reviewed. A file is carried whole
 * when a baseline file has the same fingerprint, and reviewed whole
 * otherwise: any change to the file since the baseline, even far from a
 * hunk, can change what the reviewer is shown for it.
 */
export function planIncrementalReview(
  files: readonly Pick<FileChange, 'filename' | 'patch' | 'headBlob'>[],
  reviewed: ReviewedFileIndex
): IncrementalPlan {
  const remaining = new Map(reviewed);
  const skipHunks = new Map<string, Set<number>>();
  const carriedRanges: CarriedHunkRange[] = [];
  let hunkCount = 0;

  for (const file of files) {
    if (!file.patch) continue;
    const hunks = parsePatch(file.patch);
    hunkCount += hunks.length;
    const key = fileFingerprint(file);
    const available = key ? remaining.get(key) ?? 0 : 0;
    if (!key || available === 0 || hunks.length === 0) continue;
    remaining.set(key, available - 1);
    skipHunks.set(file.filename, new Set(hunks.map((_, index) => index)));
    for (const hunk of hunks) {
      carriedRanges.push({
        path: file.filename,
        startLine: hunk.newStart,
        endLine: hunk.newStart + Math.max(hunk.newCount, 1) - 1,
      });
    }
  }

  return { skipHunks, carriedRanges, hunkCount };
}

/** The skill fields that go into a run fingerprint. */
export type FingerprintSkill = Pick<SkillDefinition, 'name' | 'prompt' | 'rootDir'>
  & Partial<Pick<SkillDefinition, 'description' | 'tools'>>;

/**
 * Hash of the files a skill can read while it reviews, so editing them
 * starts a new baseline the way editing the prompt does. A `SKILL.md`
 * directory is one skill, so its whole tree counts, frontmatter included. A
 * flat skill file shares its directory with other skills, so only the
 * resource directories next to it count. Null when the skill has no
 * directory.
 */
function skillResourcesHash(rootDir: string | undefined): string | null {
  if (!rootDir) return null;
  return existsSync(join(rootDir, 'SKILL.md'))
    ? hashFileTree(rootDir, ['.'])
    : hashFileTree(rootDir, SKILL_RESOURCE_DIRECTORIES);
}

/** The pull request fields that scope a run fingerprint. */
export type FingerprintPullRequest = Pick<PullRequestContext, 'number' | 'baseBranch'>;

/**
 * Fingerprint a skill run's config. Any change to the skill (prompt,
 * frontmatter, files it can read), the plugin package, version, or options,
 * the review source (`REVIEW_SOURCES_HASH`), `REVIEW_EPOCH`, or settings that
 * affect what gets analyzed or reported yields a new fingerprint, which
 * forces a full review. The Warden version alone is left out, so a release
 * that does not touch review source keeps earlier baselines. The base branch
 * is included because baselines are rebuilt against the current base: after
 * a retarget, an old baseline would describe a diff that was never reviewed.
 * The PR number is included for the same reason: a commit merged in from a
 * stacked PR carries that PR's checks, which reviewed a different diff.
 *
 * Throws when a skill file cannot be hashed; callers then review the full PR.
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
    sources: REVIEW_SOURCES_HASH,
    base: pr.baseBranch,
    skill: skill.name,
    description: skill.description ?? null,
    tools: skill.tools ?? null,
    prompt: sha256(skill.prompt),
    resources: skillResourcesHash(skill.rootDir),
    plugin: trigger.plugin ?? null,
    remote: trigger.remote ?? null,
    filters: trigger.filters,
    ignore: trigger.ignore ?? null,
    scan: trigger.scan ?? null,
    slicing: trigger.slicing ?? null,
    model: trigger.model ?? null,
    auxiliaryModel: trigger.auxiliaryModel ?? null,
    auxiliaryEffort: trigger.auxiliaryEffort ?? null,
    synthesisModel: trigger.synthesisModel ?? null,
    maxContextFiles: trigger.maxContextFiles ?? null,
    runtime: trigger.runtime ?? null,
    effort: trigger.effort ?? null,
    maxTurns: trigger.maxTurns ?? null,
    maxOutputTokens: trigger.maxOutputTokens ?? null,
    turnTimeoutMs: trigger.turnTimeoutMs ?? null,
    auxiliaryMaxRetries: trigger.auxiliaryMaxRetries ?? null,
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
 * Skip reasons decided by path alone. Paths are part of the file fingerprint,
 * ignore config is part of the external_id, and the built-in ignore list is
 * review source (`REVIEW_SOURCES_HASH`), so these files stay skipped for as
 * long as a baseline matches.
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
 * finding cannot be tied to the file whose hunks produced it. Leaving those
 * files out of the baseline makes the next push review them again, so the
 * finding is found and posted again. With the default review loop a finding
 * sits in the file of the hunk that produced it, plus any locations merged
 * into it. A plugin with its own `review` or `reviewSlice` can point a
 * finding at any changed file, so it is all or nothing there.
 */
export function undeliveredFiles(
  observations: readonly FindingObservation[],
  options: { customReview?: boolean } = {}
): string[] | undefined {
  const files = new Set<string>();
  for (const o of observations.filter(undelivered)) {
    const path = o.finding.location?.path;
    if (!path || options.customReview) return undefined;
    files.add(path);
    for (const location of o.finding.additionalLocations ?? []) files.add(location.path);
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
