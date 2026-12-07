import type { SkillDefinition } from '../config/schema.js';
import type { EventContext, SkillReport, SkippedFile } from '../types/index.js';
import {
  parseFileDiff,
  expandDiffContext,
  classifyFile,
  coalesceHunks,
  splitLargeHunks,
  detectLanguage,
  readSourceFileLines,
  type HunkWithContext,
} from '../diff/index.js';
import type { PreparedFile, PrepareFilesOptions, PrepareFilesResult } from './types.js';
import { applyScanPolicy } from './scan-policy.js';
import { applyIntegrityGate, integrityGateAlwaysScans } from './integrity-gate.js';
import { pluginForSkill } from './plugin-hooks.js';
import { findInertHunks } from './inert-hunks.js';
import type { WardenPlugin } from '@sentry/warden-plugin-api';

function matchingChunkingSkipPattern(
  filename: string,
  patterns: NonNullable<PrepareFilesOptions['chunking']>['filePatterns']
): string | undefined {
  return patterns?.find((pattern) => classifyFile(filename, [pattern]) === 'skip')?.pattern;
}

/**
 * Group hunks by filename into PreparedFile entries.
 */
export function groupHunksByFile(hunks: HunkWithContext[]): PreparedFile[] {
  const fileMap = new Map<string, HunkWithContext[]>();

  for (const hunk of hunks) {
    const existing = fileMap.get(hunk.filename);
    if (existing) {
      existing.push(hunk);
    } else {
      fileMap.set(hunk.filename, [hunk]);
    }
  }

  return Array.from(fileMap, ([filename, fileHunks]) => ({ filename, hunks: fileHunks }));
}

/**
 * Prepare files for analysis by parsing patches into hunks with context.
 * Returns files that have changes to analyze and files that were skipped.
 */
export function prepareFiles(
  context: EventContext,
  options: PrepareFilesOptions = {}
): PrepareFilesResult {
  const { contextLines = 20, chunking } = options;

  if (!context.pullRequest) {
    return { files: [], skippedFiles: [] };
  }

  const pr = context.pullRequest;
  const allHunks: HunkWithContext[] = [];
  const skippedFiles: SkippedFile[] = [];
  const select = options.select;
  let selectSkippedHunks = 0;

  const scanPolicy = applyScanPolicy(pr.files, {
    repoPath: context.repoPath,
    ignore: options.ignore,
    scan: options.scan,
    diffContextSource: context.diffContextSource,
    enforceChangedLineBudget: context.explicitFileTargets !== true,
    alwaysScan: options.alwaysScan,
    skipHunks: options.skipHunks,
  });
  skippedFiles.push(...scanPolicy.skippedFiles);

  for (const file of scanPolicy.files) {
    const mode = classifyFile(file.filename, chunking?.filePatterns);
    if (mode === 'skip') {
      skippedFiles.push({
        filename: file.filename,
        reason: 'pattern',
        pattern: matchingChunkingSkipPattern(file.filename, chunking?.filePatterns),
      });
      continue;
    }

    const statusMap: Record<string, 'added' | 'removed' | 'modified' | 'renamed'> = {
      added: 'added',
      removed: 'removed',
      modified: 'modified',
      renamed: 'renamed',
      copied: 'added',
      changed: 'modified',
      unchanged: 'modified',
    };
    const status = statusMap[file.status] ?? 'modified';

    const diff = parseFileDiff(file.filename, file.patch, status);

    // Skip files with no meaningful diff content (e.g., empty files)
    if (diff.hunks.length === 0 || diff.hunks.every((h) => h.newCount === 0 && h.oldCount === 0)) {
      skippedFiles.push({ filename: file.filename, reason: 'builtin' });
      continue;
    }

    // Drop hunks an earlier run already reviewed, then hunks the plugin
    // `select` hook declines. This runs before split and coalesce so indexes
    // match parsePatch order and the hook sees each hunk as authored. A fully
    // dropped file is not a skipped file, so it is left out of skippedFiles.
    const reviewedIndexes = options.skipHunks?.get(file.filename);
    const newLines = select && status !== 'removed'
      ? readSourceFileLines(context.repoPath, file.filename, context.diffContextSource)
      : null;
    const inertIndexes = newLines ? findInertHunks(file.filename, newLines, diff.hunks) : undefined;
    const language = detectLanguage(file.filename);
    const rawHunks = diff.hunks.filter((hunk, index) => {
      if (reviewedIndexes?.has(index)) return false;
      if (!select) return true;
      const keep = select({
        filename: file.filename,
        language,
        newStart: hunk.newStart,
        lines: hunk.lines,
        commentOnly: inertIndexes?.has(index) ?? false,
      });
      if (!keep) selectSkippedHunks++;
      return keep;
    });
    if (rawHunks.length === 0) {
      continue;
    }

    // Split large hunks first (handles large files becoming single hunks)
    const splitHunks = splitLargeHunks(rawHunks, {
      maxChunkSize: chunking?.coalesce?.maxChunkSize,
    });

    // Then coalesce nearby small ones if enabled (default: enabled)
    const coalesceEnabled = chunking?.coalesce?.enabled !== false;
    const hunks = coalesceEnabled
      ? coalesceHunks(splitHunks, {
          maxGapLines: chunking?.coalesce?.maxGapLines,
          maxChunkSize: chunking?.coalesce?.maxChunkSize,
        })
      : splitHunks;

    const hunksWithContext = expandDiffContext(context.repoPath, { ...diff, hunks }, {
      contextLines,
      contentSource: context.diffContextSource,
    });
    allHunks.push(...hunksWithContext);
  }

  return {
    files: groupHunksByFile(allHunks),
    skippedFiles,
    ...(select ? { selectSkippedHunks } : {}),
  };
}

export interface PrepareSkillFilesResult extends PrepareFilesResult {
  /** Set when the skill has a deterministic gate that ran on the prepared hunks. */
  hunkGate?: NonNullable<SkillReport['hunkGate']>;
  /** Set when a registered plugin's `select` hook ran on the raw hunks. */
  pluginSelect?: NonNullable<SkillReport['pluginSelect']>;
}

/**
 * Prepare files for one skill: parse the diff, then apply the skill's
 * deterministic hunk gate and the `select` hook of the plugin that ships it.
 */
export function prepareSkillFiles(
  skill: SkillDefinition,
  context: EventContext,
  options: PrepareFilesOptions = {},
  plugins?: readonly WardenPlugin[]
): PrepareSkillFilesResult {
  const plugin = pluginForSkill(plugins, skill.name);
  const select = plugin?.hooks.select;
  const { selectSkippedHunks, ...prepared } = prepareFiles(context, {
    ...options,
    alwaysScan: integrityGateAlwaysScans(skill),
    select,
  });
  const pluginSelect = plugin && select ? { plugin: plugin.name, skippedHunks: selectSkippedHunks ?? 0 } : undefined;
  const gate = applyIntegrityGate(skill, context, prepared.files);
  return {
    ...prepared,
    ...(gate && {
      files: gate.files,
      hunkGate: { skippedHunks: gate.skippedHunks, pushScoped: gate.pushScoped },
    }),
    ...(pluginSelect && { pluginSelect }),
  };
}

/** Summary for a skill run with nothing left to analyze. */
export function emptyRunSummary(
  hunkGate: PrepareSkillFilesResult['hunkGate'],
  pluginSelect?: PrepareSkillFilesResult['pluginSelect']
): string {
  return (hunkGate?.skippedHunks ?? 0) > 0 || (pluginSelect?.skippedHunks ?? 0) > 0
    ? 'No changes matched the skill gate'
    : 'No code changes to analyze';
}
