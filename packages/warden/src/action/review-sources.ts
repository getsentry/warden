/**
 * Source that decides what a review finds for a given skill and config:
 * prompts, analysis, verification, extraction, slicing and scan limits,
 * built-in ignore lists, runtime defaults, built-in skills, and the bundled
 * plugins. Paths are relative to the repository root; test files and
 * fixtures are left out.
 *
 * The action bundle cannot hash its own source, so the hash is recorded here
 * and `review-sources.test.ts` fails when it no longer matches. The hash is
 * part of every incremental fingerprint, so any change to these paths starts
 * new baselines on its own. `REVIEW_EPOCH` in `incremental.ts` covers review
 * changes outside them.
 */
export const REVIEW_SOURCE_PATHS = [
  'packages/warden/src/builtin-skills',
  'packages/warden/src/diff',
  'packages/warden/src/plugins',
  'packages/warden/src/sdk',
  'packages/warden/src/skills',
  'packages/warden-plugin-api/src',
  'packages/warden-plugin-code-review/skills',
  'packages/warden-plugin-code-review/src',
  'packages/warden-plugin-security-review/skills',
  'packages/warden-plugin-security-review/src',
] as const;

/** Hash of the files under `REVIEW_SOURCE_PATHS`. Update it with the value the test prints. */
export const REVIEW_SOURCES_HASH = 'fc754a49a3eb7d666cc4ef9cbd08ae2d';
