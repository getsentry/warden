// Skips only files that the security-review skill is told to return nothing
// for. Each skip is guaranteed waste: a model call that can only end in "no
// findings". Anything less certain goes to the model. Comment-only hunks are
// read, because a comment can hold a secret or explain away a real problem.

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

/** Why the security-review skill would skip hunks of `path`, or undefined when it reads them. */
export function securitySkipReason(path: string): 'test-or-vendored' | 'no-code-file' | undefined {
  if (SKIPPED_PATH.some((pattern) => pattern.test(path))) return 'test-or-vendored';
  if (PROSE_PATH.test(path) || BASELINE_PATH.test(path)) return 'no-code-file';
  return undefined;
}

/** Whether the security-review skill should read hunks of `path`. */
export function selectSecurityHunk(path: string): boolean {
  return securitySkipReason(path) === undefined;
}
