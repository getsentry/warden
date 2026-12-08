import type { ReviewFile, ReviewHunk, ReviewSlice } from '@sentry/warden-plugin-api';

/** Lockfiles by base name. Dependency pins, not code a security review reads. */
const LOCKFILES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'cargo.lock',
  'poetry.lock',
  'uv.lock',
  'pipfile.lock',
  'composer.lock',
  'gemfile.lock',
  'go.sum',
  'gradle.lockfile',
  'mix.lock',
  'podfile.lock',
  'packages.lock.json',
  'flake.lock',
  'pubspec.lock',
]);

/** Paths of generated, vendored, or build-output files. */
const GENERATED_PATHS: readonly RegExp[] = [
  /(^|\/)(node_modules|vendor|third_party)\//,
  /\.min\.(js|css|mjs)$/,
  /\.(js|css)\.map$/,
  /\.pb\.(go|cc|h)$/,
  /_pb2(_grpc)?\.pyi?$/,
  /\.generated\.[a-z]+$/,
  /\.g\.dart$/,
  /(^|\/)__snapshots__\//,
  /\.snap$/,
];

/** Markers code generators write near the top of a file. */
const GENERATED_MARKERS: readonly RegExp[] = [
  /@generated\b/,
  /\bcode generated\b.*\bdo not edit\b/i,
  /\bauto-?generated\b.*\bdo not (edit|modify)\b/i,
];

/** A line this long is minified or data, not code someone wrote. */
const MINIFIED_LINE_CHARS = 2000;

/** Why a file gets no review, or undefined to review it. */
export function skipReason(file: ReviewFile): 'lockfile' | 'generated' | undefined {
  const base = file.path.split('/').pop()?.toLowerCase() ?? '';
  if (LOCKFILES.has(base)) return 'lockfile';
  if (GENERATED_PATHS.some((pattern) => pattern.test(file.path))) return 'generated';
  const head = file.hunks.flatMap((hunk) => hunk.lines).slice(0, 12);
  if (head.some((line) => GENERATED_MARKERS.some((marker) => marker.test(line)))) return 'generated';
  if (file.hunks.some((hunk) => hunk.lines.some((line) => line.length > MINIFIED_LINE_CHARS))) return 'generated';
  return undefined;
}

/** The new-side lines a hunk or slice spans. A pure deletion spans the line it sits at. */
export function newRange(part: { newStart: number; newCount: number }): { start: number; end: number } {
  const start = Math.max(part.newStart, 1);
  return { start, end: start + Math.max(part.newCount, 1) - 1 };
}

/**
 * Render diff lines with new-side line numbers, so the model can point a
 * finding at an exact line. Removed lines get no number.
 */
function renderPart(part: Pick<ReviewSlice, 'oldStart' | 'oldCount' | 'newStart' | 'newCount' | 'header' | 'lines'>): string {
  const header = part.header ? ` ${part.header}` : '';
  const out = [`@@ -${part.oldStart},${part.oldCount} +${part.newStart},${part.newCount} @@${header}`];
  let line = part.newStart;
  const width = String(part.newStart + part.newCount).length;
  for (const text of part.lines) {
    const kind = text[0];
    if (kind === '-') {
      out.push(`${' '.repeat(width)} ${text}`);
    } else if (kind === '+' || kind === ' ') {
      out.push(`${String(line).padStart(width)} ${text}`);
      line++;
    } else {
      // `\ No newline at end of file` and similar markers.
      out.push(`${' '.repeat(width)} ${text}`);
    }
  }
  return out.join('\n');
}

/** One piece of the diff that goes into a prompt whole: a file, or a slice of a big file. */
export interface DiffUnit {
  file: ReviewFile;
  /** The hunks this unit shows, in full or in part. */
  hunks: readonly ReviewHunk[];
  /** The new-side line ranges this unit shows. */
  ranges: { start: number; end: number }[];
  text: string;
}

function fileHeading(file: ReviewFile): string {
  return `=== ${file.path} (${file.status}, ${file.language}) ===`;
}

/** The hunks whose new-side range overlaps `range`. */
function hunksIn(hunks: readonly ReviewHunk[], range: { start: number; end: number }): ReviewHunk[] {
  return hunks.filter((hunk) => {
    const own = newRange(hunk);
    return own.start <= range.end && own.end >= range.start;
  });
}

/**
 * Turn a file's hunks into prompt units no bigger than `maxChars`. A file
 * that fits is one unit. A bigger file is cut into Warden's slices, and
 * neighbouring slices are joined back up to the limit.
 */
export function fileUnits(
  file: ReviewFile,
  hunks: readonly ReviewHunk[],
  maxChars: number,
  slice: (file: ReviewFile, hunks: readonly ReviewHunk[]) => ReviewSlice[],
): DiffUnit[] {
  const whole = [fileHeading(file), ...hunks.map(renderPart)].join('\n');
  if (whole.length <= maxChars) {
    return [{ file, hunks, ranges: hunks.map(newRange), text: whole }];
  }
  const units: DiffUnit[] = [];
  let parts: ReviewSlice[] = [];
  let size = 0;
  const flush = (): void => {
    if (parts.length === 0) return;
    const ranges = parts.map(newRange);
    const covered = new Set(ranges.flatMap((range) => hunksIn(hunks, range)));
    units.push({
      file,
      hunks: hunks.filter((hunk) => covered.has(hunk)),
      ranges,
      text: [`${fileHeading(file)} [part ${units.length + 1}]`, ...parts.map(renderPart)].join('\n'),
    });
    parts = [];
    size = 0;
  };
  for (const part of slice(file, hunks)) {
    const text = renderPart(part);
    if (size > 0 && size + text.length > maxChars) flush();
    parts.push(part);
    size += text.length;
  }
  flush();
  return units;
}

/** Pack units into groups of at most `maxChars`, in order, so files in one directory tend to land together. */
export function packUnits(units: readonly DiffUnit[], maxChars: number): DiffUnit[][] {
  const groups: DiffUnit[][] = [];
  let current: DiffUnit[] = [];
  let size = 0;
  for (const unit of units) {
    if (current.length > 0 && size + unit.text.length > maxChars) {
      groups.push(current);
      current = [];
      size = 0;
    }
    current.push(unit);
    size += unit.text.length;
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

/** Count added and removed lines, for the file list a reviewer sees. */
export function lineCounts(hunks: readonly ReviewHunk[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line[0] === '+') added++;
      else if (line[0] === '-') removed++;
    }
  }
  return { added, removed };
}
