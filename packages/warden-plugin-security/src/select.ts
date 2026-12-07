import type { ReviewHunk } from '@sentry/warden-plugin-api';

// Skips only hunks that the security-review skill is told to return nothing
// for, or that Warden proved change no code. Each skip is guaranteed waste: a
// model call that can only end in "no findings". Anything less certain goes to
// the model.

// The skill returns no findings for test-only, fixture, vendored, and migration
// code. Python test files are matched by directory only, because a module
// such as `test_connection.py` can be production code.
const SKIPPED_PATH = [
  /(?:^|\/)(?:tests?|__tests__|__mocks__|__fixtures__|fixtures|testdata|test-data)\//,
  /(?:^|\/)(?:[\w.-]*[-_])?(?:e2e|integration|unit|functional|acceptance|smoke)[-_]tests?\//,
  /(?:^|\/)(?:e2e|testutils|test[-_]utils|test[-_]helpers)\//,
  /(?:^|\/)conftest\.py$/,
  /\.(?:test|spec)\.[cm]?[jt]sx?$/,
  /_test\.go$/,
  /(?:^|\/)(?:vitest|jest|playwright|cypress|karma)(?:\.[\w-]+)*\.config\.[cm]?[jt]s$/,
  /(?:^|\/)(?:vendor|vendored|third_party|third-party|node_modules)\//,
  /(?:^|\/)migrations\/[^/]+\.py$/,
  /(?:^|\/)alembic\/versions\//,
  /\.snap$/,
];

// Prose and data with no code path. `.mdx` runs JSX, and a `.txt` file can be
// a template or a dependency manifest, so neither counts. Check baselines list
// known lint violations and run nowhere.
const PROSE_PATH = /\.(?:md|markdown|rst|adoc)$|(?:^|\/)(?:CHANGELOG|CHANGES|HISTORY|LICENSE|NOTICE|AUTHORS)(?:\.(?:md|txt|rst))?$/i;
const BASELINE_PATH = /(?:^|[/._-])baseline\.(?:json|ya?ml|xml|neon|txt)$/i;

/** Why the security-review skill would skip this hunk of `path`, or undefined when it reads it. */
export function securitySkipReason(
  path: string,
  hunk: Pick<ReviewHunk, 'commentOnly'>
): 'test-or-vendored' | 'no-code-file' | 'no-code-change' | undefined {
  if (SKIPPED_PATH.some((pattern) => pattern.test(path))) return 'test-or-vendored';
  if (PROSE_PATH.test(path) || BASELINE_PATH.test(path)) return 'no-code-file';
  // Open question: security-review skips comment-only hunks today. Whether it
  // should keep doing so is not decided yet. See specs/skill-plugins.md.
  return hunk.commentOnly ? 'no-code-change' : undefined;
}

/**
 * Whether the security-review skill should read this hunk. Comment-only hunks
 * are skipped only when Warden marked them comment-only, so a `#` line inside
 * a Python string or a `//` line inside a template literal still counts as code.
 */
export function selectSecurityHunk(path: string, hunk: Pick<ReviewHunk, 'commentOnly'>): boolean {
  return securitySkipReason(path, hunk) === undefined;
}
