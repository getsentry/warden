import type { ReviewFile, ReviewHunk, ReviewPullRequest } from '@sentry/warden-plugin-api';
import { classifyFile, detectLanguage, parseFileDiff, readSourceFileLines, type DiffHunk } from '../../diff/index.js';
import type { EventContext, SkippedFile } from '../../types/index.js';
import { findInertHunks } from '../inert-hunks.js';
import { applyScanPolicy } from '../scan-policy.js';
import type { AnalysisSlicingConfig, SkipHunks } from '../types.js';
import type { IgnoreConfig, ScanConfig } from '../../config/schema.js';

/** Where a hunk handed to a reviewer came from, so Warden can map it back to the raw patch. */
export interface HunkOrigin {
  path: string;
  /** Index of the hunk in its file's patch, in parsePatch order. */
  index: number;
  hunk: DiffHunk;
}

/** The reviewer's view of the pull request, plus what Warden needs to map it back. */
export interface PreparedPullRequest {
  pr: ReviewPullRequest;
  /** Files Warden kept from the reviewer: ignore rules, size limits, and slicing skip patterns. */
  skippedFiles: SkippedFile[];
  /** Raw origin of every hunk in `pr.files`. Lookups go by object identity. */
  origins: WeakMap<ReviewHunk, HunkOrigin>;
}

export interface PreparePullRequestOptions {
  ignore?: IgnoreConfig;
  scan?: ScanConfig;
  slicing?: AnalysisSlicingConfig;
  /** Raw hunk indexes per file an earlier run already reviewed with this reviewer. */
  skipHunks?: SkipHunks;
  /** Files the size limits never skip, such as lockfiles for integrity-review. */
  alwaysScan?: (filename: string) => boolean;
}

const STATUS: Record<string, ReviewFile['status']> = {
  added: 'added',
  removed: 'removed',
  modified: 'modified',
  renamed: 'renamed',
  copied: 'added',
  changed: 'modified',
  unchanged: 'modified',
};

/** Which sides of a patch end without a final newline, from git's `\ No newline at end of file` lines. */
function missingFinalNewline(patch: string | undefined): { old: boolean; new: boolean } {
  const missing = { old: false, new: false };
  let previous = '';
  for (const line of (patch ?? '').split('\n')) {
    if (line.startsWith('\\')) {
      if (previous === '-' || previous === ' ') missing.old = true;
      if (previous === '+' || previous === ' ') missing.new = true;
    } else {
      previous = line[0] ?? '';
    }
  }
  return missing;
}

/**
 * Rebuild the old version of a file from its new lines and its diff. This
 * needs no git history, so it works in shallow checkouts, after the base
 * branch moved on, and for renames. `newLines` is the new file split on
 * newlines, and is empty for a removed file. Throws when the new lines do not
 * match the diff.
 */
function rebuildOldFile(
  path: string,
  newLines: readonly string[],
  hunks: readonly DiffHunk[],
  patch: string | undefined,
  removed: boolean
): string {
  // Splitting a file that ends in a newline leaves an empty last entry. It is not a line.
  const newEndsWithNewline = newLines.length > 0 && newLines[newLines.length - 1] === '';
  const lines = newEndsWithNewline ? newLines.slice(0, -1) : newLines;
  const old: string[] = [];
  let next = 0;
  const mismatch = (): Error =>
    new Error(`file.before(): ${path} does not match its diff, so Warden cannot rebuild the old version`);
  for (const hunk of hunks) {
    // A hunk that adds no lines starts after line newStart instead of at it.
    const start = hunk.newCount === 0 ? hunk.newStart : hunk.newStart - 1;
    if (start < next || start > lines.length) throw mismatch();
    old.push(...lines.slice(next, start));
    next = start;
    for (const line of hunk.lines) {
      const kind = line[0];
      const text = line.slice(1);
      if (kind === '-') {
        old.push(text);
      } else if (kind === ' ' || kind === '+') {
        if (lines[next] !== text) throw mismatch();
        if (kind === ' ') old.push(text);
        next++;
      }
    }
  }
  old.push(...lines.slice(next));
  if (old.length === 0) return '';
  // git marks a side that ends without a newline. With no mark, the old end matches the new end.
  const missing = missingFinalNewline(patch);
  const oldEndsWithNewline = removed || missing.new ? !missing.old : !missing.old && newEndsWithNewline;
  return old.join('\n') + (oldEndsWithNewline ? '\n' : '');
}

/**
 * Build the pull request a reviewer sees. Applies the same ignore rules,
 * size limits, and slicing skip patterns as Warden does for skills, marks
 * comment-only hunks, and marks hunks `skipHunks` says were reviewed before.
 * The caller has already applied the trigger's path filters to `context`.
 */
export function preparePullRequest(
  context: EventContext,
  options: PreparePullRequestOptions = {}
): PreparedPullRequest {
  const source = context.pullRequest;
  const origins = new WeakMap<ReviewHunk, HunkOrigin>();
  const skippedFiles: SkippedFile[] = [];
  const files: ReviewFile[] = [];

  if (source) {
    const scanned = applyScanPolicy(source.files, {
      repoPath: context.repoPath,
      ignore: options.ignore,
      scan: options.scan,
      diffContextSource: context.diffContextSource,
      enforceChangedLineBudget: context.explicitFileTargets !== true,
      alwaysScan: options.alwaysScan,
      skipHunks: options.skipHunks,
    });
    skippedFiles.push(...scanned.skippedFiles);

    for (const change of scanned.files) {
      const patterns = options.slicing?.filePatterns;
      if (classifyFile(change.filename, patterns) === 'skip') {
        const pattern = patterns?.find((p) => classifyFile(change.filename, [p]) === 'skip')?.pattern;
        skippedFiles.push({ filename: change.filename, reason: 'pattern', pattern });
        continue;
      }

      const status = STATUS[change.status] ?? 'modified';
      const diff = parseFileDiff(change.filename, change.patch, status);
      if (diff.hunks.length === 0 || diff.hunks.every((h) => h.newCount === 0 && h.oldCount === 0)) {
        skippedFiles.push({ filename: change.filename, reason: 'builtin' });
        continue;
      }

      const path = change.filename;
      // Reading and parsing the file costs time, so do it only when a reviewer asks.
      let newLines: string[] | null | undefined;
      const loadNewLines = (): string[] | null =>
        newLines === undefined
          ? (newLines = status === 'removed' ? null : readSourceFileLines(context.repoPath, path, context.diffContextSource))
          : newLines;
      let inert: Set<number> | undefined;
      const inertHunks = (): Set<number> => {
        if (!inert) {
          const lines = loadNewLines();
          inert = lines ? findInertHunks(path, lines, diff.hunks) : new Set<number>();
        }
        return inert;
      };
      const reviewed = options.skipHunks?.get(path);
      const hunks = diff.hunks.map((hunk, index): ReviewHunk => {
        const view: ReviewHunk = {
          oldStart: hunk.oldStart,
          oldCount: hunk.oldCount,
          newStart: hunk.newStart,
          newCount: hunk.newCount,
          ...(hunk.header ? { header: hunk.header } : {}),
          lines: hunk.lines,
          get commentOnly() {
            return inertHunks().has(index);
          },
          reviewedBefore: reviewed?.has(index) ?? false,
        };
        origins.set(view, { path, index, hunk });
        return view;
      });

      const readNewLines = (): readonly string[] => {
        if (status === 'removed') return [];
        const lines = loadNewLines();
        if (!lines) throw new Error(`Warden cannot read ${path} at the head commit`);
        return lines;
      };
      files.push({
        path,
        status,
        language: detectLanguage(path),
        hunks,
        before: async () => (status === 'added' ? undefined : rebuildOldFile(path, readNewLines(), diff.hunks, change.patch, status === 'removed')),
        after: async () => (status === 'removed' ? undefined : readNewLines().join('\n')),
      });
    }
  }

  const pr: ReviewPullRequest = {
    title: source?.title ?? '',
    body: source?.body ?? null,
    base: { ref: source?.baseBranch ?? '', sha: source?.baseSha ?? '' },
    head: { ref: source?.headBranch ?? '', sha: source?.headSha ?? '' },
    files,
    scheduled: context.eventType === 'schedule',
  };

  return { pr, skippedFiles, origins };
}
