import { spawnSync } from 'node:child_process';
import type { ReviewFile, ReviewHunk, ReviewPullRequest } from '@sentry/warden-plugin-api';
import { classifyFile, detectLanguage, parseFileDiff, readSourceFileLines, type DiffHunk } from '../../diff/index.js';
import type { EventContext, SkippedFile } from '../../types/index.js';
import { GIT_NON_INTERACTIVE_ENV } from '../../utils/exec.js';
import { findInertHunks } from '../inert-hunks.js';
import { applyScanPolicy } from '../scan-policy.js';
import type { AnalysisChunkingConfig, SkipHunks } from '../types.js';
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
  /** Files Warden kept from the reviewer: ignore rules, size limits, and chunking skip patterns. */
  skippedFiles: SkippedFile[];
  /** Raw origin of every hunk in `pr.files`. Lookups go by object identity. */
  origins: WeakMap<ReviewHunk, HunkOrigin>;
}

export interface PreparePullRequestOptions {
  ignore?: IgnoreConfig;
  scan?: ScanConfig;
  chunking?: AnalysisChunkingConfig;
  /** Raw hunk indexes per file an earlier run already reviewed with this reviewer. */
  skipHunks?: SkipHunks;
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

function gitShow(repoPath: string, spec: string): string | undefined {
  const result = spawnSync('git', ['show', spec], {
    cwd: repoPath,
    encoding: 'utf-8',
    env: { ...process.env, ...GIT_NON_INTERACTIVE_ENV },
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 64 * 1024 * 1024,
  });
  return result.status === 0 && typeof result.stdout === 'string' ? result.stdout : undefined;
}

/**
 * Build the pull request a reviewer sees. Applies the same ignore rules,
 * size limits, and chunking skip patterns as the built-in loop, marks
 * comment-only hunks, and answers `reviewedBefore` from `skipHunks`.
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
      skipHunks: options.skipHunks,
    });
    skippedFiles.push(...scanned.skippedFiles);

    for (const change of scanned.files) {
      const patterns = options.chunking?.filePatterns;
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

      const newLines = status === 'removed'
        ? null
        : readSourceFileLines(context.repoPath, change.filename, context.diffContextSource);
      const inert = newLines ? findInertHunks(change.filename, newLines, diff.hunks) : new Set<number>();
      const hunks = diff.hunks.map((hunk, index): ReviewHunk => {
        const view: ReviewHunk = {
          oldStart: hunk.oldStart,
          oldCount: hunk.oldCount,
          newStart: hunk.newStart,
          newCount: hunk.newCount,
          ...(hunk.header ? { header: hunk.header } : {}),
          lines: hunk.lines,
          commentOnly: inert.has(index),
        };
        origins.set(view, { path: change.filename, index, hunk });
        return view;
      });

      const path = change.filename;
      const repoPath = context.repoPath;
      const baseSha = source.baseSha;
      const diffSource = context.diffContextSource;
      files.push({
        path,
        status,
        language: detectLanguage(path),
        hunks,
        before: async () => (status === 'added' ? undefined : gitShow(repoPath, `${baseSha}:${path}`)),
        after: async () => {
          if (status === 'removed') return undefined;
          return readSourceFileLines(repoPath, path, diffSource)?.join('\n') ?? undefined;
        },
      });
    }
  }

  const reviewed = options.skipHunks;
  const pr: ReviewPullRequest = {
    title: source?.title ?? '',
    body: source?.body ?? null,
    base: { ref: source?.baseBranch ?? '', sha: source?.baseSha ?? '' },
    head: { ref: source?.headBranch ?? '', sha: source?.headSha ?? '' },
    files,
    reviewedBefore(_file, hunk) {
      const origin = origins.get(hunk);
      return origin !== undefined && (reviewed?.get(origin.path)?.has(origin.index) ?? false);
    },
  };

  return { pr, skippedFiles, origins };
}
