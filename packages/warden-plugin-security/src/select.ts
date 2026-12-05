import type { PluginHunk } from '@sentry/warden-plugin-api';

// Skips only hunks that the security-review skill is told to return nothing
// for, or that change no code. Each skip is guaranteed waste: a model call that
// can only end in "no findings". Anything less certain goes to the model.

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

// Prose and data with no code path. `.mdx` runs JSX, and some `.txt` files
// declare dependencies or build steps, so neither counts. Check baselines list
// known lint violations and run nowhere.
const PROSE_PATH = /\.(?:md|markdown|rst|adoc)$|(?:^|\/)(?:CHANGELOG|CHANGES|HISTORY|LICENSE|NOTICE|AUTHORS)(?:\.(?:md|txt|rst))?$/i;
const TEXT_PATH = /\.txt$/i;
const BUILD_TEXT_PATH = /(?:^|\/)(?:requirements[^/]*|constraints[^/]*|CMakeLists)\.txt$/i;
const BASELINE_PATH = /(?:^|[/._-])baseline\.(?:json|ya?ml|xml|neon|txt)$/i;

// Line comment markers by language. Rust is absent because `#[...]` is an
// attribute, and C-like `#` lines are preprocessor directives.
const HASH_COMMENT = new Set(['python', 'ruby', 'bash', 'yaml', 'toml']);
const SLASH_COMMENT = new Set(['typescript', 'javascript', 'rust', 'go', 'java', 'kotlin', 'csharp', 'c', 'cpp', 'swift', 'php']);

// A line counts as a comment only when no code follows a closing `*/`, so
// `/* note */ strcpy(dst, src)` and `*/ int x = 1;` still change code.
function isSlashCommentLine(text: string): boolean {
  if (text.startsWith('//')) return true;
  let rest = text;
  if (/^\*(?:\/|\s|$)/.test(rest)) {
    const end = rest.indexOf('*/');
    if (end === -1) return true;
    rest = rest.slice(end + 2);
  } else if (!rest.startsWith('/*')) {
    return false;
  }
  rest = rest.replace(/\/\*.*?\*\//g, '').trim();
  return rest === '' || rest.startsWith('//') || rest.startsWith('/*');
}

function isCommentLine(language: string, text: string): boolean {
  if (HASH_COMMENT.has(language)) return text.startsWith('#');
  if (SLASH_COMMENT.has(language)) return isSlashCommentLine(text);
  return false;
}

/** Why the security-review skill would skip this hunk, or undefined when it reads it. */
export function securitySkipReason(hunk: PluginHunk): 'test-or-vendored' | 'no-code-file' | 'no-code-change' | undefined {
  if (SKIPPED_PATH.some((pattern) => pattern.test(hunk.filename))) return 'test-or-vendored';
  if (PROSE_PATH.test(hunk.filename) || BASELINE_PATH.test(hunk.filename)) return 'no-code-file';
  if (TEXT_PATH.test(hunk.filename) && !BUILD_TEXT_PATH.test(hunk.filename)) return 'no-code-file';
  const changesCode = hunk.lines.some((line) => {
    if (!line.startsWith('+') && !line.startsWith('-')) return false;
    const text = line.slice(1).trim();
    return text !== '' && !isCommentLine(hunk.language, text);
  });
  return changesCode ? undefined : 'no-code-change';
}

/**
 * Whether the security-review skill should read this hunk. Changed lines on
 * both sides count, so code that a change removes or comments out still goes
 * to the model. Indentation changes count, because they move code in Python.
 */
export function selectSecurityHunk(hunk: PluginHunk): boolean {
  return securitySkipReason(hunk) === undefined;
}
